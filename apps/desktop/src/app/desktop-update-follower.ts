import { DesktopUpdatesError, type DesktopUpdates } from "@opensteer/client/connections";
import { isClientTooOldReason } from "@opensteer/client/feedback";
import { runsOnName } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import type {
  DeploymentAccessDeployment,
  DeploymentAccessUnavailable,
  DesktopLocalExecutionStatus,
  DesktopMainComputerStanding,
} from "@opensteer/protocol/desktop";
import type { DesktopUpdateStatus } from "@opensteer/protocol/maintenance";
import { CoalescedWake } from "@opensteer/shared/coalescedWake";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { DesktopUpdateFollowRecord } from "./desktop-update-preference.js";
import type { DesktopUpdateLeader } from "./desktop-updater.js";

const refreshIntervalMs = 60 * 60_000;
const refreshThrottleMs = 30_000;
const readTimeoutMs = 20_000;

interface AccessSnapshot {
  readonly mainComputer?:
    Pick<DesktopMainComputerStanding, "accountKnown" | "here" | "elsewhere"> | undefined;
  readonly deployments: readonly Pick<DeploymentAccessDeployment, "id" | "failure">[];
  /** Homes the account lists that this app could not reach, with why. */
  readonly unavailable?: readonly Pick<DeploymentAccessUnavailable, "deploymentId" | "reason">[];
}

export interface DesktopUpdateFollowerOptions {
  readonly updater: { follow(leader: DesktopUpdateLeader | null): void };
  readonly access: {
    snapshot(): AccessSnapshot;
    subscribe(listener: (snapshot: AccessSnapshot) => void): () => void;
  };
  readonly localRunner: {
    status(deploymentId: DeploymentId): Promise<{
      runner: Pick<DesktopLocalExecutionStatus["runner"], "state">;
    }>;
    subscribe(listener: () => void): () => void;
  };
  readonly powerMonitor: {
    on(event: "resume", listener: () => void): void;
    off(event: "resume", listener: () => void): void;
  };
  readonly deploymentUpdatesFor: (deploymentId: DeploymentId) => Pick<DesktopUpdates, "status">;
  readonly onInstallChange: () => void;
  /**
   * Whom this copy followed when it last ran. The updater starts from the same record, so both
   * hold that main computer's last known release until the account says otherwise.
   */
  readonly record?: {
    readonly initial: DesktopUpdateFollowRecord | null;
    save(record: DesktopUpdateFollowRecord | null): Promise<void>;
  };
  readonly log?: (event: string, fields: Readonly<Record<string, string>>) => void;
}

interface Leader {
  readonly deploymentId: DeploymentId;
  readonly name: string;
}

interface Target {
  readonly deploymentId: DeploymentId;
  readonly name: string;
  /** Absent while the new main computer has yet to report a release. */
  readonly release?: Pick<DesktopUpdateLeader, "version" | "channel">;
}

/** Undefined holds the last decision. Only a known standing can make this copy independent. */
function leaderFor(standing: AccessSnapshot["mainComputer"]): Leader | null | undefined {
  if (!standing?.accountKnown || standing.here === "unknown") return undefined;
  const { elsewhere } = standing;
  if (standing.here === "main" || !elsewhere?.deploymentId) return null;
  return {
    deploymentId: elsewhere.deploymentId,
    name: runsOnName(elsewhere.kind ?? "computer", elsewhere.name).within,
  };
}

/** Reads the main computer through maintenance, even when the Home API refuses this version. */
export class DesktopUpdateFollower {
  readonly #options: DesktopUpdateFollowerOptions;
  #leader: Leader | null | undefined;
  #target: Target | null = null;
  #blocked: DeploymentId | null = null;
  #runnerConnected: boolean | undefined;
  #reading: AbortController | undefined;
  #running: Promise<void> | null = null;
  #again = false;
  #lastReadAt = 0;
  #trailing: ReturnType<typeof setTimeout> | undefined;

  constructor(options: DesktopUpdateFollowerOptions) {
    this.#options = options;
    const initial = options.record?.initial;
    if (initial)
      this.#target = {
        deploymentId: initial.deploymentId as DeploymentId,
        name: initial.name,
        ...(initial.version === null
          ? {}
          : { release: { version: initial.version, channel: initial.channel } }),
      };
  }

  start(signal: AbortSignal): void {
    if (signal.aborted) return;
    const { access, localRunner, powerMonitor } = this.#options;
    const automatic = () => void this.#request(false);
    const hourly = setInterval(automatic, refreshIntervalMs);
    hourly.unref?.();
    powerMonitor.on("resume", automatic);
    const detachAccess = access.subscribe((snapshot) => this.#accessChanged(snapshot));
    const detachRunner = localRunner.subscribe(() => this.#runner.wake());
    signal.addEventListener(
      "abort",
      () => {
        detachAccess();
        detachRunner();
        powerMonitor.off("resume", automatic);
        clearInterval(hourly);
        this.#leader = undefined;
        this.#cancelRead();
      },
      { once: true },
    );
    this.#accessChanged(access.snapshot());
  }

  urgent(): boolean {
    return this.#blocked !== null;
  }

  get blockedDeploymentId(): DeploymentId | null {
    return this.#blocked;
  }

  /** A download may still belong to a previous main computer while the new one is offline. */
  allowsBackgroundInstall(version: string | null): boolean {
    return this.#target === null || this.#target.release?.version === version;
  }

  /** A person's check waits for the fresh target before checking the local feed. */
  refresh(): Promise<void> {
    return this.#request(true);
  }

  #accessChanged(snapshot: AccessSnapshot): void {
    const leader = leaderFor(snapshot.mainComputer);
    const changed = leader?.deploymentId !== this.#leader?.deploymentId;
    const failure =
      leader && snapshot.deployments.find((d) => d.id === leader.deploymentId)?.failure;
    // Refused while attached, or already when the account's list was checked.
    const refused =
      leader &&
      snapshot.unavailable?.some(
        (place) => place.deploymentId === leader.deploymentId && isClientTooOldReason(place.reason),
      );
    const blocked =
      leader && (isClientTooOldReason(failure?.code) || refused) ? leader.deploymentId : null;
    const urgencyChanged = this.#blocked !== blocked;
    this.#blocked = blocked;
    if (changed) {
      this.#cancelRead();
      this.#runnerConnected = undefined;
    }
    if (leader === null) {
      this.#setTarget(null);
      if (this.#leader !== null) this.#options.updater.follow(null);
    } else if (leader && changed && this.#target?.deploymentId !== leader.deploymentId) {
      this.#setTarget({ deploymentId: leader.deploymentId, name: leader.name });
      // Until its version is read, this copy waits rather than update on its own.
      this.#options.updater.follow({
        name: leader.name,
        version: null,
        channel: null,
        reachable: false,
      });
    }
    this.#leader = leader;
    if (leader && changed) this.#runner.wake();
    if (urgencyChanged || changed) this.#options.onInstallChange();
    // The account's list changes for many reasons. Only a new main computer, or a refusal that
    // starts or ends, calls for a read; its restart after an update reconnects this Runner.
    if (leader && (changed || urgencyChanged)) void this.#request(true);
  }

  // The Runner's subscription also announces activity. Only a connection edge matters here.
  readonly #runner = new CoalescedWake({
    run: async () => {
      const id = this.#leader?.deploymentId;
      if (!id) return;
      const { runner } = await this.#options.localRunner.status(id);
      if (this.#leader?.deploymentId !== id) return;
      const connected = runner.state === "running";
      if (connected && this.#runnerConnected === false) void this.#request(false);
      this.#runnerConnected = connected;
    },
  });

  /** Saved only when it changes: the hourly read of an unchanged main computer writes nothing. */
  #setTarget(target: Target | null): void {
    const previous = this.#target;
    this.#target = target;
    if (
      previous?.deploymentId === target?.deploymentId &&
      previous?.name === target?.name &&
      previous?.release?.version === target?.release?.version &&
      previous?.release?.channel === target?.release?.channel
    )
      return;
    const record: DesktopUpdateFollowRecord | null = target
      ? {
          deploymentId: target.deploymentId,
          name: target.name,
          version: target.release?.version ?? null,
          channel: target.release?.channel ?? null,
        }
      : null;
    this.#options.record
      ?.save(record)
      .catch(() => this.#options.log?.("desktop.update.follow-record-unsaved", {}));
  }

  #cancelRead(): void {
    this.#reading?.abort();
    this.#again = false;
    clearTimeout(this.#trailing);
    this.#trailing = undefined;
  }

  #request(force: boolean): Promise<void> {
    if (!this.#leader) return Promise.resolve();
    const elapsed = Date.now() - this.#lastReadAt;
    if (!force && elapsed >= 0 && elapsed < refreshThrottleMs) {
      this.#trailing ??= setTimeout(() => {
        this.#trailing = undefined;
        void this.#request(false);
      }, refreshThrottleMs - elapsed);
      this.#trailing.unref?.();
      return Promise.resolve();
    }
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#drain();
    return this.#running;
  }

  async #drain(): Promise<void> {
    try {
      while (this.#leader) {
        this.#again = false;
        clearTimeout(this.#trailing);
        this.#trailing = undefined;
        this.#lastReadAt = Date.now();
        await this.#read(this.#leader.deploymentId);
        if (!this.#again) break;
      }
    } finally {
      this.#running = null;
    }
  }

  async #read(deploymentId: DeploymentId): Promise<void> {
    const controller = new AbortController();
    this.#reading = controller;
    const { signal } = controller;
    let result: Pick<DesktopUpdateStatus, "supported" | "state"> | undefined;
    try {
      result = await withTimeout(
        this.#options.deploymentUpdatesFor(deploymentId).status({ signal }),
        readTimeoutMs,
        { signal, timeoutError: () => new Error("Main computer update check timed out.") },
      );
      if (signal.aborted) return;
    } catch (error) {
      if (signal.aborted) return;
      controller.abort();
      // An unreachable Home or an expired session says nothing about its version. A Home without
      // the endpoint, or one that never lets this person read it, can never be followed.
      if (
        error instanceof DesktopUpdatesError &&
        (error.reason === "unsupported" || error.reason === "forbidden")
      )
        result = { supported: false, state: null };
    } finally {
      this.#reading = undefined;
    }
    if (this.#leader?.deploymentId !== deploymentId) return;
    const state = result?.state;
    const pending = this.#target !== null && !this.#target.release;
    if (
      result?.supported === false ||
      // A Home that cannot update itself (a development build, or no release for it) has no
      // release to match. One outside Applications still runs a release, so keep following it.
      (state?.status === "unavailable" && state.unavailableReason === "unsupported")
    ) {
      this.#setTarget(null);
      this.#options.updater.follow(null);
    } else {
      if (state) {
        this.#setTarget({
          deploymentId,
          name: this.#leader.name,
          release: { version: state.currentVersion, channel: state.channel },
        });
      }
      if (!this.#target?.release) return;
      this.#options.updater.follow({
        name: this.#leader.name,
        ...this.#target.release,
        reachable: !!state,
      });
    }
    // The same release and name on two Homes need not produce an updater event.
    if (pending) this.#options.onInstallChange();
  }
}
