import {
  ComputerUsePlatformUnavailable,
  PortableComputerUseDriver,
  PortableComputerUseSidecar,
  selectComputerUsePlatform,
  type PortableComputerUseDriverStatus,
  type PortableComputerUseHelperResolution,
} from "./platform/index.js";
import { macAppIdentityOf } from "@opensteer/integration-core/computer-app";
import { waitForWorkerDrain, type ComputerUseWorkerDrain } from "./worker-drain.js";
import type { DesktopIphoneRunnerPort } from "../iphone/iphone-service.js";
import type {
  DesktopLockedUseStatus,
  DesktopUseComputerViewInput,
  DesktopUseComputerViewResult,
} from "@opensteer/protocol/desktop";
import { desktopComputerUseUnsupported } from "@opensteer/protocol/desktop";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  ComputerViewHelperRequestSchema,
  ComputerUseHelperRequestSchema,
  computerUseHelperProtocolVersion,
  computerUseMaxInstalledApps,
  computerUseOutOfTimeSentence,
  type LoginReceiverKey,
  type ComputerUseHelperEvent,
  type ComputerUseLockedConsole,
  type ComputerUseHelperMethod,
  ComputerUseDataStatusResultSchema,
  type AppleDataBridgeMethod,
  type ComputerUsePermissions,
  type ComputerUsePermissionPane,
  type ComputerUseResolvedApp,
} from "@opensteer/protocol";
import {
  ComputerUseBridgeServer,
  ComputerUseSessionCleanupCoordinator,
  ComputerUseSessionOwnership,
  type AppleDataBridgePort,
  type ComputerUseAgentSession,
  type ComputerUseBridgeHelperPort,
  type ComputerUseBridgeServerOptions,
  type PasswordsAuthorityPort,
} from "./computer-use-bridge-server.js";
import {
  ComputerUseHelperClient,
  ComputerUseHelperFailure,
  untilComputerUseDeadline,
  type ComputerUseHelperExit,
  type ComputerUseHelperRequestOptions,
  type ComputerUseHelperResult,
} from "./helper-client.js";
import {
  ComputerUseLifecycleLockBusy,
  ensureHelperInstalled,
  installedComputerUseHelperVersion,
  verifyBundledComputerUseHelper,
  type ComputerUseHelperProcess,
} from "./helper-install.js";
import { computerUseHelperLockPath, computerUseHelperSocketPath } from "./helper-paths.js";
import { readLockedUseStatus, setLockedUseEnabled, type LockedUseProcess } from "./locked-use.js";

/**
 * How long the helper connection may sit with no session and no request
 * before this app lets it go. The helper quits after fifteen minutes with no
 * connection, and a connection kept for a status probe every thirty seconds
 * would keep it running for as long as this app does.
 */
const defaultIdleDisconnectMs = 60_000;
/**
 * The deadline of work somebody at this Mac asked for — the permissions panel,
 * an approval's app lookup — which names none of its own.
 */
const defaultRequestTimeoutMs = 30_000;
/** How often replacing a computer use helper that still serves iMessage is tried. */
const retireChannelIntervalMs = 30_000;

interface LockedUseRuntimeFailure {
  readonly detail: string;
  /** A fresh signed-helper handshake may recover this without reinstalling. */
  readonly retryable: boolean;
}
/**
 * How long quitting waits for the helper to take `helper.exit`. Over a live
 * connection that is one round trip; after an idle disconnect it is the
 * reconnect without a launch (the lifecycle lock, the installed bundle's
 * signature, peer verification, hello), which takes a few hundred
 * milliseconds. It fits inside the two seconds the shutdown gives computer use,
 * beside closing the bridges. A helper that misses it stays until its own
 * fifteen-minute idle exit, which is also what ends a helper after a crash.
 */
export const computerUseHelperExitTimeoutMs = 1_000;

/**
 * Computer use's place in the desktop's shutdown, which every way this app
 * quits runs: Quit Completely, a restart to install an update, and macOS
 * ending it. Its two seconds cover the bridges and the bounded exit request.
 */
export function computerUseShutdownStep(computerUse: Pick<ComputerUseService, "stop">) {
  return {
    component: "computer-use",
    step: "stop",
    order: 50,
    timeoutMs: 2_000,
    stop: () => computerUse.stop(),
  } as const;
}

/** A Mac whose helper was never installed has neither grant, and was never asked for one. */
const notSetUpPermissions: ComputerUsePermissions = {
  accessibility: "denied",
  screenRecording: "denied",
};

export interface ComputerUseBridgeHandle {
  readonly token: string;
  readonly url: URL;
}

/** Where every slot's Runner hands the Host's approval frames, by slot. */

/** An app call on this Mac that found one of the helper's grants missing. */
export type ComputerUseDataPermissionPort = NonNullable<
  ComputerUseBridgeServerOptions["onDataPermissionRequired"]
>;

export interface ComputerUseServiceOptions {
  /** The Mac's app data, whose Runner requests arrive on the same bridges. */
  readonly appleData?: AppleDataBridgePort & { forgetGrants(): void };
  readonly macSession?: ComputerUseBridgeServerOptions["macSession"];
  readonly appBundleId: string;
  readonly appVersion: string;
  /** Settles before the Mac helper is first installed or launched; see `earlier-helper.ts`. */
  readonly beforeInstall?: () => Promise<void>;
  /** The helper this build ships, already resolved for packaged/development. */
  readonly bundledHelperPath: () => string;
  readonly homeDirectory?: string;
  readonly idleDisconnectMs?: number;
  readonly lockedUseRun?: LockedUseProcess;
  /** How long quitting waits for the helper to take `helper.exit`. */
  readonly exitTimeoutMs?: number;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  /** The one clock every deadline on this Mac is read against. */
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  /**
   * Why computer use is off for this launch, as the person reads it: set where the launch runs no
   * native helpers (a trial), whatever the platform.
   */
  readonly unsupported?: string;
  /**
   * The Windows or Linux driver behind this desktop's bridge: by default the one the platform
   * strategy names (`platform/`), `false` for none. Never used on a Mac, whose Swift helper is
   * reached exactly as before.
   */
  readonly portable?: PortableComputerUseDriver | false;
  /**
   * The Windows or Linux driver this build launches when none is listening, resolved and
   * verified for packaged or development (`platform/sidecar.ts`). Without it a driver started
   * some other way is still reached, and none is launched. Never read on a Mac.
   */
  readonly portableHelper?: () =>
    PortableComputerUseHelperResolution | Promise<PortableComputerUseHelperResolution>;
  /** The environment a Linux strategy reads its runtime directory and display server from. */
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: ComputerUseHelperProcess;
  readonly teamId: string | null;
  /** The menu bar's Stop: closed, no agent's request reaches the helper. */
}

/**
 * Everything the Runner is not allowed to do itself: installing, verifying and
 * launching the helper, the one IPC client every slot shares, and one loopback
 * bridge per slot.
 *
 * It is wired for **every** supervised slot: computer use reaches a Mac through
 * the `integrations` module.
 *
 * A readiness probe never installs or launches anything it does not have to:
 * a Mac where computer use was never set up reports both grants missing, and a
 * helper that is asleep is answered for by the grants it last reported. Real
 * work — a session, the picker, an approval, the permissions panel — is what
 * installs and launches the helper, and the connection goes again once it has
 * been idle, so the helper's own idle quit can happen.
 *
 * On anything but macOS the service is inert: `startForSlot` answers null and
 * no environment variable is set, which is exactly how the Runner states
 * "Computer use needs the Opensteer desktop app on this Mac."
 */
export class ComputerUseService {
  readonly #bridges = new Map<string, ComputerUseBridgeServer>();
  /** A removed listener can still be closing its previous worker's resources. */
  readonly #workerDrains = new Map<string, ComputerUseWorkerDrain>();
  readonly #cleanup: ComputerUseSessionCleanupCoordinator;
  readonly #bridgeHelper: ComputerUseBridgeHelperPort;
  readonly #now: () => number;
  readonly #options: ComputerUseServiceOptions;
  readonly #ownership = new ComputerUseSessionOwnership();
  readonly #platform: NodeJS.Platform;
  /** A Windows or Linux driver speaking protocol 12; undefined on a Mac and where computer use is off. */
  readonly #portable: PortableComputerUseDriver | undefined;
  #client: ComputerUseHelperClient | null = null;
  #clientPromise: Promise<ComputerUseHelperClient> | null = null;
  /**
   * What installing works to while it is in flight: the latest deadline of the
   * requests waiting on it, so one that joins late is not refused for an
   * earlier one's lack of time.
   */
  #installing: { at: number } | null = null;
  #retiringChannel: Promise<boolean> | undefined;
  #retireChannelAgainAt = -Infinity;
  /**
   * Every bridge connection's interest in the helper, held here rather than on
   * a client: a Runner connects before the helper is reached, and one that
   * connected while the helper could not be installed must still hear a Stop
   * from the helper that a later request brings up.
   */
  readonly #helperEvents = new Set<(event: ComputerUseHelperEvent) => void>();
  readonly #helperDisconnects = new Set<() => void>();

  #dataPermissionRequired: ComputerUseDataPermissionPort | null = null;
  /** Work this service has started and not finished, connecting included. */
  #active = 0;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** The grants the helper last reported since this app started, if it has. */
  #ownerViewVersion: number | undefined;
  #ownerInputVersion: 2 | undefined;
  #videoProfile: 1 | undefined;
  #computerUseVersion: 2 | undefined;
  #loginReceiver: LoginReceiverKey | null = null;
  readonly #capabilityListeners = new Set<() => void>();
  #lastKnownPermissions: ComputerUsePermissions | null = null;
  #lockedUse: DesktopLockedUseStatus = {
    state: "unavailable",
    detail: "Locked Use has not been checked on this Mac yet.",
  };
  #lockedUseChecked = false;
  #lockedUseAvailable = true;
  #lockedUseConsole: ComputerUseLockedConsole | undefined;
  #lockedUseInstallation: DesktopLockedUseStatus = this.#lockedUse;
  #lockedUseRuntimeFailure: LockedUseRuntimeFailure | undefined;
  #lockedUseQueue: Promise<void> = Promise.resolve();
  #lockedUseWarmPromise: Promise<void> | undefined;
  /** Invalidates every asynchronous qualification started before this generation. */
  #lockedUseQualificationEpoch = 0;
  #lockedUseChanging = false;
  #stopped = false;

  constructor(options: ComputerUseServiceOptions) {
    this.#now = options.now ?? Date.now;
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#portable =
      options.unsupported === undefined ? portableDriverFor(this.#platform, options) : undefined;
    this.#portable?.onEvent((event) => {
      for (const listener of this.#helperEvents) listener(event);
    });
    this.#portable?.onDisconnect(() => {
      for (const listener of this.#helperDisconnects) listener();
    });
    this.#portable?.onChanged(() => {
      for (const listener of this.#capabilityListeners) listener();
    });
    this.#bridgeHelper = this.#createHelperPort();
    this.#cleanup = new ComputerUseSessionCleanupCoordinator({
      helper: this.#bridgeHelper,
      ...(options.log === undefined ? {} : { log: options.log }),
      now: this.#now,
      ownership: this.#ownership,
    });
  }

  get supported(): boolean {
    return (
      (this.#platform === "darwin" || this.#portable !== undefined) &&
      this.#options.unsupported === undefined
    );
  }

  /**
   * Whether this Windows or Linux computer reaches its driver now, or why not; undefined on a
   * Mac and wherever computer use is off.
   */
  portableStatus(): PortableComputerUseDriverStatus | undefined {
    return this.#portable?.status();
  }

  /** The Swift helper's paths: its install, grants and Locked Use. A Mac's alone. */
  get #macHelper(): boolean {
    return this.#platform === "darwin" && this.#options.unsupported === undefined;
  }

  /** Reads the signed native installer's view; this never prompts or changes the Mac. */
  async lockedUseStatus(): Promise<DesktopLockedUseStatus> {
    let answer: DesktopLockedUseStatus | undefined;
    const operation = this.#lockedUseQueue.then(async () => {
      answer = await this.#refreshLockedUseStatus();
    });
    this.#lockedUseQueue = operation.catch(() => undefined);
    await operation;
    return answer ?? this.#lockedUse;
  }

  /**
   * Installs or removes the opt-in mechanism. Calls serialize because two
   * administrator prompts must never race to rewrite one authorization rule.
   */
  async setLockedUse(enabled: boolean): Promise<DesktopLockedUseStatus> {
    let answer: DesktopLockedUseStatus | undefined;
    const operation = this.#lockedUseQueue.then(async () => {
      if (!this.#macHelper) {
        answer = {
          state: "unavailable",
          detail: this.#options.unsupported ?? desktopComputerUseUnsupported,
        };
        this.#lockedUseRuntimeFailure = undefined;
        this.#setLockedUseInstallation(answer);
        this.#lockedUseChecked = true;
        return;
      }
      if (this.#active > 0 || this.#ownership.size > 0 || (this.#client?.pendingRequests ?? 0) > 0)
        throw new Error("Stop active computer use on this Mac before changing Locked Use.");
      this.#lockedUseChanging = true;
      try {
        answer = await setLockedUseEnabled(
          {
            bundledHelperPath: this.#options.bundledHelperPath(),
            ...(this.#options.lockedUseRun === undefined
              ? {}
              : { commandRun: this.#options.lockedUseRun }),
            platform: this.#platform,
            ...(this.#options.run === undefined ? {} : { signatureRun: this.#options.run }),
            teamId: this.#options.teamId,
          },
          enabled,
        );
        this.#lockedUseRuntimeFailure = undefined;
        this.#setLockedUseInstallation(answer);
        this.#lockedUseChecked = true;
        const restarted = await this.#restartHelperAfterLockedUseChange();
        if (answer.state === "enabled") {
          if (restarted) await this.#qualifyLockedUseHelper();
          else {
            this.#setLockedUseRuntimeRepair(
              "Locked Use is installed, but another Opensteer is still using the previous native service. Close computer use there, then repair Locked Use.",
            );
          }
        }
        answer = this.#lockedUse;
      } finally {
        this.#lockedUseChanging = false;
      }
    });
    this.#lockedUseQueue = operation.catch(() => undefined);
    await operation;
    return answer ?? this.#lockedUse;
  }

  async #refreshLockedUseStatus(): Promise<DesktopLockedUseStatus> {
    if (!this.#macHelper) {
      this.#setLockedUseStatus({
        state: "unavailable",
        detail: this.#options.unsupported ?? desktopComputerUseUnsupported,
      });
      this.#lockedUseChecked = true;
      return this.#lockedUse;
    }
    this.#setLockedUseInstallation(
      await readLockedUseStatus({
        bundledHelperPath: this.#options.bundledHelperPath(),
        ...(this.#options.lockedUseRun === undefined
          ? {}
          : { commandRun: this.#options.lockedUseRun }),
        platform: this.#platform,
        ...(this.#options.run === undefined ? {} : { signatureRun: this.#options.run }),
        teamId: this.#options.teamId,
      }),
    );
    this.#lockedUseChecked = true;
    return this.#lockedUse;
  }

  #warmLockedUseCapability(): Promise<void> {
    const existing = this.#lockedUseWarmPromise;
    if (existing) return existing;
    const warming = (async () => {
      if (!this.#lockedUseChecked) await this.lockedUseStatus();
      if (
        this.#lockedUseInstallation.state === "enabled" &&
        this.#lockedUseConsole === undefined &&
        (this.#lockedUseRuntimeFailure?.retryable ?? true)
      ) {
        await this.#qualifyLockedUseHelper();
      }
    })()
      .catch((error: unknown) => {
        this.#logError("desktop.computer-use.locked-use-warm-failed", error);
      })
      .finally(() => {
        if (this.#lockedUseWarmPromise === warming) this.#lockedUseWarmPromise = undefined;
      });
    this.#lockedUseWarmPromise = warming;
    return warming;
  }

  #log(event: string, message: string): void {
    this.#options.log?.(event, { message });
  }

  #logError(event: string, error: unknown): void {
    if (error instanceof Error) this.#log(event, error.message.slice(0, 500));
    else this.#log(event, String(error).slice(0, 500));
  }

  async #qualifyLockedUseHelper(): Promise<void> {
    const epoch = ++this.#lockedUseQualificationEpoch;
    const deadline = this.#now() + 30_000;
    let client: ComputerUseHelperClient | undefined;
    try {
      client = await this.#connect(deadline);
      if (!this.#isCurrentLockedUseQualification(epoch, client)) return;
      await client.handshake(deadline);
      if (!this.#isCurrentLockedUseQualification(epoch, client)) return;
      if (this.#lockedUseConsole === undefined) {
        this.#setLockedUseRuntimeRepair(
          "Locked Use is installed, but the signed native service could not qualify it. Repair or remove it.",
        );
      } else {
        this.#lockedUseRuntimeFailure = undefined;
        this.#setLockedUseStatus(this.#lockedUseInstallation);
      }
    } catch (error) {
      if (!this.#isCurrentLockedUseQualification(epoch, client)) return;
      this.#setLockedUseRuntimeRepair(
        error instanceof Error
          ? `Locked Use could not start: ${error.message.slice(0, 400)}`
          : "Locked Use could not start. Repair or remove it.",
        !(error instanceof ComputerUseHelperFailure && error.code === "incompatible-version"),
      );
    }
  }

  async #restartHelperAfterLockedUseChange(): Promise<boolean> {
    this.#invalidateLockedUseQualification();
    let client = this.#client;
    let outcome: ComputerUseHelperExit | "failed" | "unanswered";
    try {
      // A disconnected Desktop can still share a helper owned by Stable,
      // Beta or another window. Constructing the client installs nothing new
      // when the bundle is current, and `requestExit` itself never launches.
      client ??= await this.#connect(this.#now() + defaultRequestTimeoutMs);
      outcome = await this.#askHelperToExit(client);
    } catch (error) {
      outcome = "failed";
      this.#logError("desktop.computer-use.locked-use-helper-probe-failed", error);
    }
    try {
      await client?.close();
    } catch {
      // The helper normally closes first after accepting exit.
    }
    this.#ownerViewVersion = undefined;
    this.#ownerInputVersion = undefined;
    this.#videoProfile = undefined;
    this.#computerUseVersion = undefined;
    this.#lockedUseAvailable = true;
    this.#lockedUseConsole = undefined;
    this.#forgetClient();
    return outcome === "exiting" || outcome === "not-running";
  }

  /**
   * The slot's bridge, or null where computer use does not exist.
   *
   * Starting it does not start the helper: the listener and the token are what
   * the Runner needs in its environment, and the helper is launched by the
   * first request that actually needs it.
   */
  async startForSlot(
    deploymentIdInput: string,
    passwords?: PasswordsAuthorityPort,
    iphone?: DesktopIphoneRunnerPort,
  ): Promise<ComputerUseBridgeHandle | null> {
    if (!this.supported || this.#stopped) return null;
    // Locked Use discovery performs signature checks and a bounded native
    // status subprocess. It warms in the background so ordinary unlocked
    // bridge startup retains its original latency. Only a Mac has Locked Use.
    if (this.#macHelper) void this.#warmLockedUseCapability();
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const previousDrain = this.#workerDrains.get(deploymentId);
    if (previousDrain) {
      // A different supervisor may have owned the old slot. Check at the
      // service boundary too, before creating a listener or resuming a bridge.
      await waitForWorkerDrain(previousDrain);
      if (this.#workerDrains.get(deploymentId) === previousDrain)
        this.#workerDrains.delete(deploymentId);
      if (this.#stopped) return null;
    }
    const existing = this.#bridges.get(deploymentId);
    if (existing) {
      await existing.resumeWorker();
      if (this.#stopped) return null;
      return { token: existing.token, url: existing.url };
    }
    const server = new ComputerUseBridgeServer({
      cleanup: this.#cleanup,
      appleData: this.#appleDataPort(),
      helper: this.#bridgeHelper,
      lockedUse: {
        available: () =>
          this.#lockedUse.state === "enabled" &&
          this.#lockedUseConsole !== undefined &&
          this.#lockedUseAvailable,
        console: () => (this.#lockedUse.state === "enabled" ? this.#lockedUseConsole : undefined),
        subscribe: (listener) => {
          this.#capabilityListeners.add(listener);
          return () => this.#capabilityListeners.delete(listener);
        },
      },
      macSession: this.#options.macSession,
      ...(iphone ? { iphone } : {}),
      ...(passwords ? { passwords } : {}),
      // Every slot's Runner shares one helper: each line says which Home's Runner asked.
      ...(this.#options.log === undefined
        ? {}
        : {
            log: (event: string, fields?: Readonly<Record<string, string>>) =>
              this.#options.log?.(event, { ...fields, deploymentId }),
          }),
      now: this.#now,
      onDataPermissionRequired: (input) => this.#dataPermissionRequired?.(input),
      ownership: this.#ownership,
    });
    const url = await server.start();
    if (this.#stopped) {
      await server.close();
      return null;
    }
    this.#bridges.set(deploymentId, server);
    return { token: server.token, url };
  }

  async useComputerViewOnThisMac(
    input: DesktopUseComputerViewInput,
  ): Promise<DesktopUseComputerViewResult> {
    this.#assertMacHelper();
    const bridge = this.#bridges.get(input.deploymentId);
    if (!bridge) return { activated: false, reason: "unavailable" };
    try {
      await bridge.activateView(input);
      return { activated: true };
    } catch (error) {
      if (error instanceof ComputerUseHelperFailure) {
        switch (error.code) {
          case "no-session":
            return { activated: false, reason: "view-ended" };
          case "app-not-allowed":
          case "app-not-found":
          case "app-not-running":
            return { activated: false, reason: "app-changed" };
          case "permission-required":
            return { activated: false, reason: "permission-required" };
        }
      }
      // The renderer IPC boundary records unexpected activation causes once,
      // then returns its fixed human result. This path bypasses Runner logging.
      throw error;
    }
  }

  /**
   * Receives every slot's approval lists and outcomes. Desktop main holds no
   * Host connection of its own: each Host reaches this Mac through the Runner
   * it supervises, on that Runner's own authenticated stream.
   */

  /**
   * Hears every slot's app call that found a macOS grant missing, whichever
   * Deployment it came from: the grant is this Mac's, and so is the person who
   * can give it.
   */
  attachDataPermissionOffers(port: ComputerUseDataPermissionPort): () => void {
    this.#dataPermissionRequired = port;
    return () => {
      if (this.#dataPermissionRequired === port) this.#dataPermissionRequired = null;
    };
  }

  workerDisconnected(deploymentIdInput: string): ComputerUseWorkerDrain {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const existing = this.#workerDrains.get(deploymentId);
    if (existing) return existing;
    const bridge = this.#bridges.get(deploymentId);
    if (!bridge) {
      const settled = Promise.resolve(true);
      return { settled, withinGrace: settled };
    }
    const drain = bridge.beginWorkerShutdown();
    this.#workerDrains.set(deploymentId, drain);
    return drain;
  }

  async stopForSlot(deploymentId: string): Promise<void> {
    const server = this.#bridges.get(deploymentId);
    if (!server) return;
    const drain = this.workerDisconnected(deploymentId);
    this.#bridges.delete(deploymentId);
    void drain.settled.then((confirmed) => {
      if (
        confirmed &&
        !this.#bridges.has(deploymentId) &&
        this.#workerDrains.get(deploymentId) === drain
      )
        this.#workerDrains.delete(deploymentId);
    });
    await server.close();
  }

  /**
   * The two grants, read without prompting, for somebody at this Mac. Unlike a
   * Runner's readiness probe it launches the helper, because the permissions
   * panel is where computer use is set up.
   */
  /** Refuses, before any setup panel opens, a helper this build would never launch. */
  async verifyBundledHelper(): Promise<void> {
    this.#assertMacHelper();
    await verifyBundledComputerUseHelper({
      bundledAppPath: this.#options.bundledHelperPath(),
      ...(this.#options.run === undefined ? {} : { run: this.#options.run }),
      teamId: this.#options.teamId,
    });
  }

  async permissions(): Promise<ComputerUsePermissions> {
    this.#assertSupported();
    return (await this.#request("permissions.get", {})).permissions;
  }

  /** A person at this Mac initiated the pick. No agent session is opened. */
  async pickPoint() {
    this.#assertMacHelper();
    return (await this.#request("point.pick", {}, { deadline: this.#now() + 90_000 })).crop;
  }

  /**
   * Requests the single grant the person chose. Only somebody at this keyboard
   * reaches it; no Runner does.
   */
  async requestPermissions(pane: ComputerUsePermissionPane): Promise<ComputerUsePermissions> {
    this.#assertSupported();
    return (await this.#request("permissions.request", { pane })).permissions;
  }

  /**
   * The person at this Mac may have changed a grant. Forget what each helper
   * last reported so every slot's Runner reads its apps' readiness from the
   * helper again, reconnecting or launching an installed helper if needed,
   * rather than waiting for the Runner's next round.
   */
  announceGrantsChanged(): void {
    this.#lastKnownPermissions = null;
    this.#options.appleData?.forgetGrants();
    for (const bridge of this.#bridges.values()) bridge.announceGrantsChanged();
  }

  async setupApps(input: import("@opensteer/protocol").ComputerUseInstalledAppsParams) {
    this.#assertSupported();
    return this.#request("apps.installed", input);
  }
  async resolveApp(app: string): Promise<ComputerUseResolvedApp> {
    this.#assertSupported();
    return (await this.#request("app.resolve", { app })).app;
  }

  /**
   * One app's icon for the approval panel. `app.resolve` carries none — only
   * the picker listing does — so this asks the listing for that bundle id,
   * which the helper matches on the Mac and draws icons for only the matches.
   */
  async appIcon(bundleId: string): Promise<string | null> {
    if (!this.supported) return null;
    const result = await this.#request("apps.installed", {
      icons: true,
      limit: computerUseMaxInstalledApps,
      offset: 0,
      query: bundleId,
    });
    const key = bundleId.toLowerCase();
    return (
      result.apps.find(({ identity }) => macAppIdentityOf(identity)?.bundleId.toLowerCase() === key)
        ?.iconPng ?? null
    );
  }

  /** Agent sessions open on this Mac's apps, across every slot. */
  get agentSessions(): number {
    return this.#ownership.sessions;
  }

  /** Each agent session on this Mac's apps, as far as this Mac knows it. */
  agentSessionDetails(): readonly ComputerUseAgentSession[] {
    return this.#ownership.agentSessions();
  }

  onAgentSessionsChanged(listener: () => void): () => void {
    return this.#ownership.subscribe(listener);
  }

  /**
   * This app is quitting — Quit Completely, a restart to install an update, or
   * macOS ending it. Every bridge closes, then the helper this app used is
   * asked to exit with it (`helper.exit`), and the connection closes. Quitting
   * never waits on the helper past `exitTimeoutMs`: a helper that does not
   * answer stays until its own idle exit.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#invalidateLockedUseQualification();
    this.#cancelIdleDisconnect();
    const bridges = [...this.#bridges.values()];
    this.#bridges.clear();
    const results = await Promise.allSettled(bridges.map((server) => server.close()));
    const errors: unknown[] = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    const client = this.#client;
    this.#client = null;
    this.#loginReceiver = null;
    this.#clientPromise = null;
    if (client) await this.#askHelperToExit(client);
    await this.#portable?.close();
    try {
      await client?.close();
    } catch (error) {
      errors.push(error);
    }
    this.#cleanup.dispose();
    if (errors.length) throw new AggregateError(errors, "Computer-use shutdown failed.");
  }

  /** Never throws and never outlasts `exitTimeoutMs`; callers decide whether staying is acceptable. */
  async #askHelperToExit(
    client: ComputerUseHelperClient,
  ): Promise<ComputerUseHelperExit | "failed" | "unanswered"> {
    const limit = this.#options.exitTimeoutMs ?? computerUseHelperExitTimeoutMs;
    const deadline = this.#now() + limit;
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      client.requestExit(deadline).then(
        (exit) => exit,
        () => "failed" as const,
      ),
      new Promise<"unanswered">((resolvePromise) => {
        timer = setTimeout(() => resolvePromise("unanswered"), limit);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    this.#options.log?.("desktop.computer-use.helper-exit", { outcome });
    return outcome;
  }

  /** Refuses, on Windows and Linux, what only the Mac's Swift helper does. */
  #assertMacHelper(): void {
    this.#assertSupported();
    if (!this.#macHelper)
      throw new ComputerUseHelperFailure("unsupported", "This is only available on a Mac.");
  }

  #assertSupported(): void {
    if (!this.supported) {
      throw new ComputerUseHelperFailure(
        "unsupported",
        this.#options.unsupported ?? desktopComputerUseUnsupported,
      );
    }
  }

  /** Opensteer Apple Data on a Mac; a Windows or Linux driver refuses it all as Apple's. */
  #appleDataPort(): AppleDataBridgePort {
    const { appleData } = this.#options;
    if (appleData)
      return {
        readinessDataGrants: async (options) => await appleData.readinessDataGrants(options),
        request: async (method, params, options) => {
          const ask = async () => await appleData.request(method, params, options);
          if (method !== "imessage.poll" && method !== "imessage.send") return await ask();
          try {
            return await ask();
          } catch (error) {
            if (!(error instanceof ComputerUseHelperFailure)) throw error;
            if (error.code !== "incompatible-version") throw error;
            // Nothing was read or sent: this Mac's computer use helper still serves the channel.
            if (!(await this.#retireEarlierChannel(options.deadline))) throw error;
            return await ask();
          }
        },
        ...(appleData.servesPlugins
          ? { servesPlugins: async () => (await appleData.servesPlugins?.()) === true }
          : {}),
        ...(appleData.pluginCall
          ? { pluginCall: (params, options) => appleData.pluginCall!(params, options) }
          : {}),
      };
    const refuse = async (
      method: AppleDataBridgeMethod,
      params: unknown,
      options: { readonly deadline: number },
    ): Promise<unknown> => {
      if (this.#portable) return await this.#portable.request(method, params, options);
      throw new ComputerUseHelperFailure("unsupported", "This is only available on a Mac.");
    };
    return {
      readinessDataGrants: async (options) =>
        ComputerUseDataStatusResultSchema.parse(await refuse("data.status", {}, options)).grants,
      request: refuse,
    };
  }

  /**
   * Puts this build's computer use helper in place of one from before Opensteer Apple Data, which
   * can still send iMessages; the install asks that one to quit first. Nothing is launched. False
   * when it is still there: an agent may be using it, so it is tried again only after a while.
   */
  async #retireEarlierChannel(deadline: number): Promise<boolean> {
    if (this.#stopped || !this.supported) return false;
    if (!this.#retiringChannel) {
      if (this.#now() < this.#retireChannelAgainAt) return false;
      this.#retireChannelAgainAt = this.#now() + retireChannelIntervalMs;
      this.#retiringChannel = this.#ensureInstalled({ at: deadline })
        .then(
          ({ protocolVersion }) => (protocolVersion ?? 0) >= computerUseHelperProtocolVersion,
          (error: unknown) => {
            this.#logError("desktop.computer-use.channel-not-retired", error);
            return false;
          },
        )
        .finally(() => {
          this.#retiringChannel = undefined;
        });
    }
    return await untilComputerUseDeadline(this.#retiringChannel, deadline, this.#now);
  }

  async #ensureInstalled(deadline: { readonly at: number }) {
    const { homeDirectory, log, run } = this.#options;
    await this.#options.beforeInstall?.();
    return await ensureHelperInstalled({
      bundledAppPath: this.#options.bundledHelperPath(),
      deadline,
      ...(homeDirectory === undefined ? {} : { homeDirectory }),
      ...(log === undefined ? {} : { log }),
      now: this.#now,
      ...(run === undefined ? {} : { run }),
      teamId: this.#options.teamId,
    });
  }

  /**
   * One helper client for every slot: a second connection would be a second
   * peer for the helper to verify and a second place for a session to be
   * owned, and the helper serializes every action on the Mac either way.
   */
  #createHelperPort(): ComputerUseBridgeHelperPort {
    return {
      onDisconnect: (listener) => {
        this.#helperDisconnects.add(listener);
        return () => {
          this.#helperDisconnects.delete(listener);
        };
      },
      onEvent: (listener) => {
        this.#helperEvents.add(listener);
        return () => {
          this.#helperEvents.delete(listener);
        };
      },
      ownerViewVersion: () => this.#ownerViewVersion,
      ownerInputVersion: () => this.#ownerInputVersion,
      videoProfile: () => (this.#portable ? this.#portable.videoProfile() : this.#videoProfile),
      computerUseVersion: () =>
        this.#portable ? (this.#portable.connected ? 2 : undefined) : this.#computerUseVersion,
      // The v12 description a Runner that opted in reads on `permissions.get`. A Mac's
      // helper reports none, so every Mac bridge answer stays exactly what it was.
      ...(this.#portable ? { driver: () => this.#portable?.description() } : {}),
      loginReceiver: () => this.#loginReceiver,
      onCapabilitiesChanged: (listener) => {
        this.#capabilityListeners.add(listener);
        return () => this.#capabilityListeners.delete(listener);
      },
      attachDisplay: async (token, onFrame, onLost, options) => {
        // A Windows or Linux driver streams on its own media pipe, attached by the same token.
        if (this.#portable) {
          if (this.#stopped)
            throw new ComputerUseHelperFailure("failed", "Computer use is shutting down.");
          return await this.#portable.attachDisplay(token, onFrame, onLost, options);
        }
        const client = await this.#connect(
          options.deadline ?? this.#now() + defaultRequestTimeoutMs,
        );
        return await client.attachDisplay(token, onFrame, onLost, options);
      },
      readinessPermissions: async (options) => await this.#readinessPermissions(options),
      request: async (method, params, options) => await this.#request(method, params, options),
    };
  }

  /**
   * The grants as a Runner's status probe asks for them: from the helper when
   * it is connected, which is cheap and bypasses its work queue; otherwise
   * from what it last reported. Only when nothing has been reported since this
   * app started or since the person may have changed a grant does a probe
   * launch an installed helper, and a Mac with no helper installed is not set
   * up — it is never installed for a probe.
   */
  async #readinessPermissions(
    options: ComputerUseHelperRequestOptions,
  ): Promise<ComputerUsePermissions> {
    this.#assertSupported();
    if (this.#portable) {
      // A v12 driver is asked each time: it is the person's own process, and its remedies
      // (a declined portal, an elevated window) change without this app hearing of it.
      const result = (await this.#request("permissions.get", {}, options)) as {
        readonly permissions: ComputerUsePermissions;
      };
      return result.permissions;
    }
    const client = this.#client;
    if (client?.connected) {
      const result = await client.request("permissions.get", {}, options);
      this.#lastKnownPermissions = result.permissions;
      return result.permissions;
    }
    if (this.#lastKnownPermissions) return this.#lastKnownPermissions;
    const installed = await installedComputerUseHelperVersion({
      ...(this.#options.homeDirectory === undefined
        ? {}
        : { homeDirectory: this.#options.homeDirectory }),
      ...(this.#options.run === undefined ? {} : { run: this.#options.run }),
    });
    if (installed === null) return notSetUpPermissions;
    return (await this.#request("permissions.get", {}, options)).permissions;
  }

  /**
   * One piece of real work on the helper, which may install and launch it.
   * While any is in flight the connection is not idle.
   *
   * Its deadline is fixed here, as it arrives, and installing, connecting and
   * the frame itself all work to that one instant: none restarts the count.
   */
  async #request<Method extends ComputerUseHelperMethod>(
    method: Method,
    params: unknown,
    options: ComputerUseHelperRequestOptions = {},
  ): Promise<ComputerUseHelperResult<Method>> {
    if (this.#lockedUseChanging) {
      throw new ComputerUseHelperFailure(
        "failed",
        "Locked Use is being changed on this Mac. Try again when it finishes.",
      );
    }
    const deadline = options.deadline ?? this.#now() + defaultRequestTimeoutMs;
    if (this.#portable) {
      this.#assertSupported();
      if (this.#stopped)
        throw new ComputerUseHelperFailure("failed", "Computer use is shutting down.");
      // A relayed owner-input batch carries its own monotonic deadline; the driver client counts
      // in this clock, so the time left is carried across rather than the default allowance.
      const portableDeadline =
        options.deadline === undefined && options.ownerInputDeadline !== undefined
          ? this.#now() + Math.max(0, options.ownerInputDeadline - performance.now())
          : deadline;
      // The wire callbacks travel to the driver frame that can have an effect, so a Stop that
      // lands before the write keeps it unwritten and the bridge's epoch commits on its answer.
      const result = await this.#portable.request(method, params, {
        deadline: portableDeadline,
        signal: options.signal,
        admitted: options.admitted,
        onWireSettled: options.onWireSettled,
      });
      if (method === "permissions.get" || method === "permissions.request")
        this.#rememberPermissions(result);
      return result as ComputerUseHelperResult<Method>;
    }
    const receivedAt = performance.now();
    this.#active += 1;
    this.#cancelIdleDisconnect();
    try {
      const client = await this.#connect(deadline);
      this.#requireCurrentClient(client);
      if (method === "session.open" || method === "session.act") {
        await client.handshake(deadline);
        const request = ComputerUseHelperRequestSchema.safeParse({ id: 0, method, params });
        if (!request.success)
          throw new ComputerUseHelperFailure(
            "failed",
            "This computer use request could not be read.",
          );
        if (request.data.method === "session.act") {
          const receiver = this.#loginReceiver;
          for (const action of request.data.params.actions) {
            if (action.type !== "type" || typeof action.text === "string") continue;
            const binding = action.text.sealed.binding;
            if (
              !receiver ||
              binding.connectionId !== receiver.connectionId ||
              binding.connectionGeneration !== receiver.connectionGeneration ||
              binding.expiresAt <= this.#now()
            )
              throw new ComputerUseHelperFailure(
                "unsupported",
                "This saved login's connection ended. Request it again.",
              );
          }
        }
      }
      if (method === "view.windows" || method === "window.resolve") {
        await client.handshake(deadline);
        if (this.#ownerViewVersion !== 3)
          throw new ComputerUseHelperFailure(
            "unsupported",
            "This Mac's helper does not support owner window selection.",
          );
      } else if (method.startsWith("view.")) {
        await client.handshake(deadline);
        const request = ComputerViewHelperRequestSchema.parse({ id: 0, method, params });
        if (this.#ownerViewVersion !== 3)
          throw new ComputerUseHelperFailure(
            "unsupported",
            "This Mac's helper does not support owner views.",
          );
        const remaining =
          request.params.leaseDurationMs - Math.ceil(performance.now() - receivedAt);
        if (remaining <= 0 && method !== "view.close")
          throw new ComputerUseHelperFailure("no-session", "That owner view lease has expired.");
        params = { ...request.params, leaseDurationMs: Math.max(1, remaining) };
      }
      if (method === "display.input-reset" || method === "display.input") {
        await client.handshake(deadline);
        if (this.#ownerInputVersion !== 2)
          throw new ComputerUseHelperFailure(
            "unsupported",
            "This Mac's helper does not support owner input.",
          );
      }
      // A handshake may have overlapped Desktop shutdown or a deliberate
      // helper replacement. Never let a request leave on that retired client.
      this.#requireCurrentClient(client);
      const result = await client.request(method, params, { ...options, deadline });
      this.#requireCurrentClient(client);
      if (method === "permissions.get" || method === "permissions.request") {
        this.#rememberPermissions(result);
      }
      return result;
    } catch (error) {
      // A helper outside this app's protocol range is usually one the other
      // channel installed, or one that would not stop for the last install.
      // Forgetting the client is what retries the install on the next
      // request, which replaces an older one once it can be stopped.
      if (error instanceof ComputerUseHelperFailure && error.code === "incompatible-version") {
        this.#ownerViewVersion = undefined;
        this.#ownerInputVersion = undefined;
        this.#videoProfile = undefined;
        this.#computerUseVersion = undefined;
        this.#lockedUseAvailable = true;
        this.#lockedUseConsole = undefined;
        this.#forgetClient();
      }
      if (error instanceof ComputerUseLifecycleLockBusy) {
        throw new ComputerUseHelperFailure("failed", error.message, { cause: error });
      }
      throw error;
    } finally {
      this.#active -= 1;
      this.#scheduleIdleDisconnect();
    }
  }

  #rememberPermissions(result: unknown): void {
    if (typeof result !== "object" || result === null || !("permissions" in result)) return;
    const { permissions } = result as { readonly permissions: ComputerUsePermissions };
    this.#lastKnownPermissions = permissions;
  }

  #setLockedUseStatus(status: DesktopLockedUseStatus): void {
    const changed =
      status.state !== this.#lockedUse.state || status.detail !== this.#lockedUse.detail;
    this.#lockedUse = status;
    if (changed) for (const listener of this.#capabilityListeners) listener();
  }

  #setLockedUseInstallation(status: DesktopLockedUseStatus): void {
    this.#lockedUseInstallation = status;
    if (status.state !== "enabled") this.#lockedUseRuntimeFailure = undefined;
    if (status.state === "enabled" && this.#lockedUseRuntimeFailure) {
      this.#setLockedUseStatus({
        state: "repair-required",
        detail: this.#lockedUseRuntimeFailure.detail,
      });
      return;
    }
    this.#setLockedUseStatus(status);
  }

  #setLockedUseRuntimeRepair(detail: string, retryable = false): void {
    this.#lockedUseRuntimeFailure = { detail, retryable };
    this.#setLockedUseStatus({ state: "repair-required", detail });
  }

  #invalidateLockedUseQualification(): void {
    this.#lockedUseQualificationEpoch += 1;
  }

  #isCurrentLockedUseQualification(
    epoch: number,
    client: ComputerUseHelperClient | undefined,
  ): boolean {
    return (
      !this.#stopped &&
      this.#lockedUseQualificationEpoch === epoch &&
      (client === undefined || this.#client === client)
    );
  }

  #forgetClient(): void {
    this.#invalidateLockedUseQualification();
    const client = this.#client;
    const hadReceiver = this.#loginReceiver !== null;
    this.#client = null;
    this.#loginReceiver = null;
    if (hadReceiver) for (const listener of this.#capabilityListeners) listener();
    this.#clientPromise = null;
    void client?.close().catch(() => undefined);
  }

  #cancelIdleDisconnect(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
  }

  #scheduleIdleDisconnect(): void {
    this.#cancelIdleDisconnect();
    if (this.#stopped || !this.#client) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined;
      const client = this.#client;
      if (!client?.connected) return;
      // A qualified opt-in service is intentionally resident. Letting this
      // authenticated connection go would let the helper take its ordinary
      // idle exit; a replacement helper first launched while the console is
      // locked must require a verified manual unlock before a new episode.
      // Explicit Desktop quit and Locked Use repair/removal still use
      // `helper.exit`, so residency never outlives the feature or the app.
      if (this.#lockedUseInstallation.state === "enabled" && this.#lockedUseConsole !== undefined) {
        return;
      }
      // A session open anywhere, or anything in flight, is a connection in
      // use; it is looked at again once that finishes.
      if (this.#active > 0 || client.pendingRequests > 0 || this.#ownership.size > 0) {
        this.#scheduleIdleDisconnect();
        return;
      }
      this.#options.log?.("desktop.computer-use.helper-idle-disconnect");
      void client.disconnect();
    }, this.#options.idleDisconnectMs ?? defaultIdleDisconnectMs);
    this.#idleTimer.unref();
  }

  async #connect(deadline: number): Promise<ComputerUseHelperClient> {
    this.#assertSupported();
    if (this.#stopped) {
      throw new ComputerUseHelperFailure("failed", "Computer use is shutting down on this Mac.");
    }
    // Nothing is installed or launched for a request that can no longer use it.
    if (deadline <= this.#now()) {
      throw new ComputerUseHelperFailure("failed", computerUseOutOfTimeSentence);
    }
    const existing = this.#clientPromise;
    if (existing) {
      if (this.#installing) this.#installing.at = Math.max(this.#installing.at, deadline);
      return await untilComputerUseDeadline(existing, deadline, this.#now);
    }
    const due = { at: deadline };
    const creating = (async () => {
      const installed = await this.#ensureInstalled(due);
      if (this.#stopped) throw this.#shuttingDownFailure();
      let client: ComputerUseHelperClient;
      client = new ComputerUseHelperClient({
        appBundleId: this.#options.appBundleId,
        appVersion: this.#options.appVersion,
        helperAppPath: installed.path,
        helperLockPath: computerUseHelperLockPath(this.#options.homeDirectory),
        helperProtocolVersion: installed.protocolVersion,
        launchFreshInstance: installed.launchFreshInstance,
        ...(this.#options.log === undefined ? {} : { log: this.#options.log }),
        now: this.#now,
        onHandshake: ({
          permissions,
          ownerViewVersion,
          ownerInputVersion,
          videoProfile,
          loginText,
          lockedUseAvailable,
          lockedUseConsole,
        }) => {
          if (this.#stopped || this.#client !== client) return;
          this.#loginReceiver = loginText ?? null;
          this.#ownerViewVersion = ownerViewVersion;
          this.#ownerInputVersion = ownerInputVersion;
          this.#videoProfile = videoProfile;
          this.#lockedUseConsole = lockedUseConsole;
          this.#lockedUseAvailable = lockedUseAvailable ?? true;
          if (lockedUseConsole !== undefined && this.#lockedUseRuntimeFailure?.retryable) {
            // A signed helper advertising the exact capability is stronger
            // evidence than an earlier transient connection failure. A helper
            // that explicitly refused the required restart remains a repair
            // until the repair flow proves that process actually exited.
            this.#lockedUseRuntimeFailure = undefined;
            this.#setLockedUseStatus(this.#lockedUseInstallation);
          }
          // Only a helper of this app's own protocol gets this far. A Mac whose
          // macOS lacks window groups still speaks it; the helper refuses each
          // window call with the sentence that says why.
          this.#computerUseVersion = 2;
          this.#lastKnownPermissions = permissions;
          for (const listener of this.#capabilityListeners) listener();
        },
        onLockedUseAvailability: (available) => {
          if (this.#stopped || this.#client !== client) return;
          if (this.#lockedUseAvailable === available) return;
          this.#lockedUseAvailable = available;
          for (const listener of this.#capabilityListeners) listener();
        },
        ...(this.#options.run === undefined ? {} : { run: this.#options.run }),
        socketPath: computerUseHelperSocketPath(this.#options.homeDirectory),
        teamId: this.#options.teamId,
        verifierAppPath: this.#options.bundledHelperPath(),
      });
      client.onEvent((event) => {
        if (this.#stopped || this.#client !== client) return;
        for (const listener of Array.from(this.#helperEvents)) listener(event);
        // A session the person stopped may have been the last one.
        this.#scheduleIdleDisconnect();
      });
      client.onDisconnect(() => {
        if (this.#stopped || this.#client !== client) return;
        this.#loginReceiver = null;
        const hadLockedUse = this.#lockedUseConsole !== undefined;
        this.#lockedUseAvailable = true;
        this.#lockedUseConsole = undefined;
        for (const listener of Array.from(this.#helperDisconnects)) listener();
        if (hadLockedUse) for (const listener of this.#capabilityListeners) listener();
      });
      if (this.#stopped) {
        await client.close().catch(() => undefined);
        throw this.#shuttingDownFailure();
      }
      this.#client = client;
      return client;
    })();
    this.#clientPromise = creating;
    this.#installing = due;
    void creating.then(
      () => {
        if (this.#installing === due) this.#installing = null;
      },
      () => {
        if (this.#clientPromise === creating) this.#clientPromise = null;
        if (this.#installing === due) this.#installing = null;
      },
    );
    return await untilComputerUseDeadline(creating, deadline, this.#now);
  }

  #requireCurrentClient(client: ComputerUseHelperClient): void {
    if (this.#stopped || this.#client !== client) throw this.#shuttingDownFailure();
  }

  #shuttingDownFailure(): ComputerUseHelperFailure {
    return new ComputerUseHelperFailure("failed", "Computer use is shutting down on this Mac.");
  }
}

/** The Windows or Linux driver this desktop reaches, if computer use is on here at all. */
function portableDriverFor(
  platform: NodeJS.Platform,
  options: ComputerUseServiceOptions,
): PortableComputerUseDriver | undefined {
  // A Mac keeps its Swift helper; a trial or otherwise switched-off desktop has none.
  if (platform === "darwin" || options.unsupported !== undefined || options.portable === false)
    return undefined;
  if (options.portable) return options.portable;
  const strategy = selectComputerUsePlatform(platform, {
    ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  if (strategy instanceof ComputerUsePlatformUnavailable || strategy.kind !== "v12-driver") {
    if (strategy instanceof ComputerUsePlatformUnavailable)
      options.log?.("desktop.computer-use.platform-unavailable", { reason: strategy.message });
    return undefined;
  }
  const sidecar = options.portableHelper
    ? new PortableComputerUseSidecar({
        strategy,
        resolve: options.portableHelper,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.log === undefined ? {} : { log: options.log }),
      })
    : undefined;
  return new PortableComputerUseDriver({
    strategy,
    clientVersion: options.appVersion,
    ...(sidecar ? { sidecar } : {}),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
}
