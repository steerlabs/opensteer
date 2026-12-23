import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ExitControl, ExitReport } from "@opensteer/protocol";
import { HelperCleanupFailed, HelperOwnerConflict, type HelperCall } from "./helper.js";

/**
 * The single persisted intent for this Mac's browser exit: either chosen by
 * one owned Home (`desired: "chosen"`) or marked to be torn down and
 * unregistered (`desired: "off"`). Legacy fields (`removing`, `keyRemoved`,
 * `forgotten`) are accepted on read and normalized into `desired`.
 */
export const ExitBindingSchema = z.strictObject({
  desired: z.enum(["chosen", "off"]).optional(),
  home: z.string().optional(),
  ownerId: z.uuid().optional(),
  revision: z.int().positive().optional(),
  notifyHome: z.boolean().optional(),
  removedLocally: z.boolean().optional(),
  corrupt: z.boolean().optional(),
  removing: z.boolean().optional(),
  keyRemoved: z.boolean().optional(),
  forgotten: z.boolean().optional(),
});

export type ExitBinding =
  | {
      readonly desired: "chosen";
      readonly home: string;
      readonly ownerId: string;
      readonly revision: number;
    }
  | {
      readonly desired: "off";
      readonly home?: string;
      readonly ownerId?: string;
      readonly revision?: number;
      readonly notifyHome?: boolean;
      readonly removedLocally?: boolean;
      readonly corrupt?: boolean;
    };

export function normalizeExitBinding(raw: unknown): ExitBinding {
  const parsed = ExitBindingSchema.safeParse(raw);
  if (!parsed.success) return { desired: "off", corrupt: true, removedLocally: false };
  const data = parsed.data;
  const baseIdentity = {
    ...(data.home ? { home: data.home } : {}),
    ...(data.ownerId ? { ownerId: data.ownerId } : {}),
    ...(data.revision ? { revision: data.revision } : {}),
  };
  if (data.desired === "off" || data.forgotten || data.removing || data.corrupt) {
    return {
      desired: "off",
      ...baseIdentity,
      ...(data.notifyHome || data.forgotten ? { notifyHome: true } : {}),
      ...(data.removedLocally || data.forgotten ? { removedLocally: true } : {}),
      ...(data.corrupt ? { corrupt: true } : {}),
    };
  }
  if (!data.home || !data.ownerId || !data.revision) {
    return { desired: "off", corrupt: true, removedLocally: false };
  }
  return {
    desired: "chosen",
    home: data.home,
    ownerId: data.ownerId,
    revision: data.revision,
  };
}

export type ServiceRegistrationState = "approved" | "pending" | "off" | "unknown";
export type ApprovalOutcome = "declined" | "installed" | "existing" | "cleanup_failed";

export interface HomeConnectionInfo {
  readonly owned?: boolean;
  readonly name?: string;
}

interface Ports {
  helper: HelperCall;
  hold: (active: boolean) => void;
  approve: (homeName: string) => Promise<boolean | ApprovalOutcome>;
  unregister: () => Promise<void>;
  save: (binding: ExitBinding | null) => Promise<void>;
  serviceStatus?: () => Promise<ServiceRegistrationState>;
  expectedBinarySha256?: () => string | null;
  restartForUpdate?: () => Promise<boolean>;
  canEnable?: boolean;
}
type Send = (report: ExitReport) => void;

interface Connection {
  readonly send: Send;
  readonly owned: boolean;
  readonly name: string;
}

// Only Desktop main can cross this boundary. Persist the local intent ("chosen"
// for one owned Home, or "off" until cleanup finishes), never a peer address,
// relay token, target, or private key.
export class BrowserExitService {
  readonly #ports: Ports;
  readonly #connections = new Map<string, Connection>();
  #binding: ExitBinding | null;
  #tick: ReturnType<typeof setTimeout> | undefined;
  #expires: ReturnType<typeof setTimeout> | undefined;
  #last: { sequence: number; start: number; mono: number } | undefined;
  #sequence = 0;
  #suspended = false;
  #carrying = false;
  #queue = Promise.resolve();

  constructor(ports: Ports, binding: ExitBinding | null = null) {
    this.#ports = ports;
    this.#binding = binding;
  }

  get canEnable() {
    return this.#ports.canEnable !== false;
  }

  get enabled() {
    return this.#binding?.desired === "chosen";
  }

  /** True whenever anything of ours is present locally and can/must be removed. */
  get removable() {
    if (!this.#binding) return false;
    return this.#binding.desired === "chosen" || !this.#binding.removedLocally;
  }

  get carrying() {
    return this.#carrying;
  }

  #setCarrying(active: boolean) {
    this.#carrying = active;
    this.#ports.hold(active);
  }

  #run<T>(effect: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(effect);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * One reconciliation rule: compare persisted intent against what is really
   * registered and running, and put it right. Does nothing when intent is null
   * (untouched Mac), so native code and the helper are never loaded before consent.
   */
  reconcile() {
    return this.#run(async () => {
      if (!this.#binding) return;
      if (this.#binding.desired === "off") {
        if (this.#binding.removedLocally) {
          if (this.#binding.notifyHome && this.#binding.home && this.#binding.revision) {
            this.#revoke(this.#binding);
          } else if (!this.#binding.ownerId) {
            this.#binding = null;
            await this.#ports.save(null);
          }
          return;
        }
        await this.#reconcileOff(this.#binding);
        return;
      }
      await this.#reconcileChosen(this.#binding);
    });
  }

  connect(home: string, send: Send, info: HomeConnectionInfo = {}) {
    this.#connections.set(home, {
      send,
      owned: info.owned ?? true,
      name: info.name?.trim() || "your Opensteer",
    });
    if (!this.#binding) return;
    if (this.#binding.desired === "off") {
      if (!this.#binding.removedLocally) {
        void this.reconcile().catch(() => undefined);
      } else if (this.#binding.home === home && this.#binding.notifyHome) {
        this.#revoke(this.#binding);
      }
      return;
    }
    if (this.#binding.home === home) {
      void this.#run(async () => {
        if (this.#binding?.desired === "chosen" && this.#binding.home === home) {
          await this.#reconcileChosen(this.#binding);
        }
      })
        .catch(() => undefined)
        .finally(() => {
          if (this.#binding?.desired === "chosen" && this.#binding.home === home) {
            this.#schedule(0);
          }
        });
    }
  }

  #revoke(binding: Extract<ExitBinding, { desired: "off" }>) {
    clearTimeout(this.#tick);
    if (!binding.home || !binding.revision) return;
    const connection = this.#connections.get(binding.home);
    if (!connection || this.#binding !== binding || this.#suspended) return;
    this.#tick = setTimeout(() => this.#revoke(binding), 20000);
    this.#tick.unref();
    connection.send({ op: "revoked", revision: binding.revision });
  }

  /**
   * Single check for a chosen Mac: compare running and registered state against
   * intent. Returns the live status when ready, or null with an optional retry
   * delay when already handled (off-transitioned, unreachable, or updated).
   */
  async #inspectChosen(binding: Extract<ExitBinding, { desired: "chosen" }>) {
    if (this.#suspended || this.#binding !== binding) return { status: null, retryMs: null };
    const status = await this.#ports.helper("status").catch(() => null);
    if (this.#binding !== binding || this.#suspended) return { status: null, retryMs: null };
    if (!status) {
      this.#setCarrying(false);
      const sm = await this.#ports.serviceStatus?.().catch(() => "unknown");
      if (sm === "off") {
        // The service is no longer registered at all: "off" wins and notifies Home.
        await this.#transitionOff(binding, { notifyHome: true, skipKeyErase: true });
        return { status: null, retryMs: null };
      }
      return { status: null, retryMs: 20000 };
    }
    const expectedSha = this.#ports.expectedBinarySha256?.() ?? null;
    if (
      expectedSha &&
      status.binarySha256 &&
      status.binarySha256 !== expectedSha &&
      this.#ports.restartForUpdate
    ) {
      this.#setCarrying(false);
      await this.#ports.restartForUpdate().catch(() => false);
      return { status: null, retryMs: 2000 };
    }
    return { status, retryMs: null };
  }

  #schedule(ms: number) {
    clearTimeout(this.#tick);
    const binding = this.#binding;
    if (
      !binding ||
      binding.desired !== "chosen" ||
      this.#suspended ||
      !this.#connections.has(binding.home)
    )
      return;
    this.#tick = setTimeout(
      () =>
        void this.#run(async () => {
          const { status, retryMs } = await this.#inspectChosen(binding);
          if (!status) {
            if (retryMs !== null) this.#schedule(retryMs);
            return;
          }
          const safe = !!(
            status.publicKey &&
            status.leaseSupported &&
            status.keyRemovalSupported &&
            !status.keyRemovalPending
          );
          const up = !!(
            safe &&
            status.state === "up" &&
            status.tunnelUp &&
            status.safety?.failClosed &&
            status.safety.antiLanActive &&
            status.safety.rulesVerified
          );
          if (!up) this.#setCarrying(false);
          const connection = this.#connections.get(binding.home);
          if (safe && connection && !this.#suspended && this.#binding === binding) {
            this.#last = { sequence: ++this.#sequence, start: Date.now(), mono: performance.now() };
            connection.send({
              op: "beat",
              sequence: this.#sequence,
              revision: binding.revision,
              up,
            });
          }
          this.#schedule(status.state === "degraded" ? 2000 : 20000);
        }).catch(() => this.#schedule(20000)),
      ms,
    );
    this.#tick.unref();
  }

  async #reconcileChosen(binding: Extract<ExitBinding, { desired: "chosen" }>) {
    await this.#inspectChosen(binding);
  }

  control(home: string, control: ExitControl) {
    const connection = this.#connections.get(home);
    if (!connection) return Promise.resolve();
    const { send } = connection;
    return this.#run(async () => {
      if (this.#connections.get(home) !== connection || this.#suspended) return;
      const ports = this.#ports;
      if (control.op === "enable") {
        let installedNow = false;
        let attemptedKey = false;
        const previous = this.#binding;
        const reusableRetryOwner =
          previous?.desired === "off" &&
          previous.removedLocally === true &&
          !previous.notifyHome &&
          previous.home === home &&
          !!previous.ownerId;
        const activeExisting = previous?.desired === "chosen" && previous.home === home;
        try {
          // A paired (non-account) Home or unbundled install may never pop the question.
          if (!connection.owned || !this.canEnable) {
            throw new Error("forbidden");
          }
          if (previous && !activeExisting && !reusableRetryOwner) {
            throw new Error("busy");
          }
          const rawApproval = await ports.approve(connection.name);
          const approval: ApprovalOutcome =
            rawApproval === true
              ? activeExisting
                ? "existing"
                : "installed"
              : rawApproval === false
                ? "declined"
                : rawApproval;
          if (approval === "cleanup_failed") {
            const pendingOff: ExitBinding = { desired: "off", removedLocally: false };
            this.#binding = pendingOff;
            await ports.save(pendingOff);
            send({ op: "declined", requestId: control.requestId });
            return;
          }
          if (approval === "declined") {
            throw new Error("declined");
          }
          installedNow = approval === "installed";
          if (this.#connections.get(home) !== connection || this.#suspended) {
            throw new Error("disconnected");
          }
          const status = await ports.helper("status");
          if (
            !status.binarySha256 ||
            !status.leaseSupported ||
            !status.keyRemovalSupported ||
            status.keyRemovalPending
          ) {
            throw new Error("unavailable");
          }
          if (!activeExisting && !reusableRetryOwner && status.publicKey) {
            throw new Error("already enrolled");
          }
          const binding: Extract<ExitBinding, { desired: "chosen" }> = {
            desired: "chosen",
            home,
            ownerId: previous?.ownerId ?? randomUUID(),
            revision: control.revision,
          };
          // A lost reply must leave enough information to retry with the same owner.
          await ports.save(binding);
          this.#binding = binding;
          attemptedKey = true;
          const { publicKey } = await ports
            .helper("key", { ownerId: binding.ownerId })
            .catch(async (error: unknown) => {
              if (error instanceof HelperOwnerConflict) {
                this.#binding = activeExisting ? previous : null;
                await ports.save(this.#binding);
              }
              throw error;
            });
          if (this.#connections.get(home) === connection && !this.#suspended) {
            send({ op: "enrol", publicKey, requestId: control.requestId });
            this.#schedule(1000);
          } else if (installedNow) {
            // Home disconnected after key creation and before enrol could be sent:
            // roll back what this attempt installed so nothing is left orphaned.
            await this.#transitionOff(binding, {
              notifyHome: false,
              skipKeyErase: false,
              keepOwnerOnUnreachable: true,
            }).catch(() => undefined);
          }
        } catch (error) {
          // One rule: any failed fresh install rolls back what this attempt
          // installed (erasing any key we may have created and unregistering
          // the daemon) so telling Home "declined" never leaves a service running.
          if (installedNow) {
            const ownerConflict = error instanceof HelperOwnerConflict;
            const rollbackSource: ExitBinding =
              this.#binding ?? ({ desired: "off", removedLocally: false } as const);
            await this.#transitionOff(rollbackSource, {
              notifyHome: false,
              skipKeyErase: !attemptedKey || ownerConflict,
              keepOwnerOnUnreachable: attemptedKey && !ownerConflict,
            }).catch(() => undefined);
          }
          if (this.#connections.get(home) === connection) {
            send({ op: "declined", requestId: control.requestId });
          }
        }
        return;
      }

      const b = this.#binding;
      if (!b || b.home !== home || b.revision !== control.revision) return;
      if (control.op === "remove") {
        if (b.desired === "off" && b.removedLocally) {
          this.#binding = null;
          clearTimeout(this.#tick);
          await ports.save(null);
        } else {
          await this.#transitionOff(b, { notifyHome: false });
        }
        return;
      }
      if (b.desired !== "chosen") return;
      const issued = this.#last;
      if (!issued || issued.sequence !== control.sequence) return;
      this.#last = undefined;
      const remaining = Math.floor(
        60000 - Math.max(Date.now() - issued.start, performance.now() - issued.mono, 0),
      );
      const t = control.target;
      if (!t.active || remaining < 1000) {
        await this.#stop();
        return;
      }
      try {
        const { effective } = await ports.helper("target", {
          ownerId: b.ownerId,
          leaseMs: remaining,
          ipv6Mode: "block",
          peerPublicKey: t.peerPublicKey,
          peerEndpoint: t.peerEndpoint,
          relayUdpAddr: t.relayUdpAddr,
          relayTcpAddr: t.relayTcpAddr,
          relayToken: t.relayToken,
        });
        if (
          effective.peerPublicKey !== t.peerPublicKey ||
          effective.exitTunnelIpv4 !== "10.200.88.1" ||
          effective.clientTunnelIpv4 !== "10.200.88.2" ||
          effective.dnsListenAddr !== "10.200.88.1:53535" ||
          effective.leaseRemainingMs <= 0 ||
          effective.ipv6Mode !== "block"
        )
          throw new Error("mapping");
        const status = await ports.helper("status");
        if (this.#suspended || this.#connections.get(home) !== connection) return this.#stop();
        const up = !!(
          status.state === "up" &&
          status.tunnelUp &&
          status.safety?.failClosed &&
          status.safety.antiLanActive &&
          status.safety.rulesVerified &&
          status.target?.effective?.peerPublicKey === t.peerPublicKey
        );
        this.#setCarrying(up);
        clearTimeout(this.#expires);
        this.#expires = setTimeout(
          () => this.#setCarrying(false),
          Math.min(remaining, effective.leaseRemainingMs),
        );
        this.#expires.unref();
        if (!up) this.#schedule(2000);
      } catch {
        await this.#stop();
      }
    });
  }

  async #stop() {
    this.#last = undefined;
    clearTimeout(this.#expires);
    this.#setCarrying(false);
    if (this.#binding?.desired === "chosen") {
      await this.#ports.helper("target/remove", {}).catch(() => undefined);
    }
  }

  async #transitionOff(
    from: ExitBinding,
    options: {
      readonly notifyHome: boolean;
      readonly skipKeyErase?: boolean;
      readonly keepOwnerOnUnreachable?: boolean;
    },
  ) {
    clearTimeout(this.#tick);
    this.#last = undefined;
    clearTimeout(this.#expires);
    this.#setCarrying(false);
    const off: Extract<ExitBinding, { desired: "off" }> = {
      desired: "off",
      ...(from.home ? { home: from.home } : {}),
      ...(from.ownerId ? { ownerId: from.ownerId } : {}),
      ...(from.revision ? { revision: from.revision } : {}),
      ...(options.notifyHome && from.home && from.revision ? { notifyHome: true } : {}),
      ...(from.desired === "off" && from.corrupt ? { corrupt: true } : {}),
      removedLocally: false,
    };
    this.#binding = off;
    await this.#ports.save(off);
    await this.#reconcileOff(off, {
      skipKeyErase: options.skipKeyErase === true,
      keepOwnerOnUnreachable: options.keepOwnerOnUnreachable === true,
    });
  }

  /**
   * "Off" always wins and never deadlocks on a stopped/disabled helper or an
   * unreachable Home. Only a live helper explicitly reporting `cleanup_failed`
   * (rollback verification failed) blocks unregistering — and even then Home is
   * told `revoked` immediately so it stops routing here while cleanup retries.
   */
  async #reconcileOff(
    off: Extract<ExitBinding, { desired: "off" }>,
    options: { readonly skipKeyErase?: boolean; readonly keepOwnerOnUnreachable?: boolean } = {},
  ) {
    clearTimeout(this.#tick);
    this.#last = undefined;
    clearTimeout(this.#expires);
    this.#setCarrying(false);

    let keyEraseUnreachable = false;
    if (!options.skipKeyErase) {
      try {
        await this.#ports.helper("key/remove", {});
        await this.#ports.helper("stop", {}).catch(() => undefined);
      } catch (error) {
        if (error instanceof HelperCleanupFailed) {
          // Tell Home immediately and retry while local cleanup stays pending
          // (Remove visible) and we do not unregister yet.
          if (off.notifyHome && off.home && off.revision) this.#revoke(off);
          throw error;
        }
        if (error instanceof HelperOwnerConflict) {
          // Another OS user on this shared Mac owns the live helper: NEVER
          // unregister or stop their daemon. Clear only our own local state.
          if (off.notifyHome && off.home && off.revision && !off.corrupt) {
            const done: Extract<ExitBinding, { desired: "off" }> = {
              desired: "off",
              home: off.home,
              ...(off.ownerId ? { ownerId: off.ownerId } : {}),
              revision: off.revision,
              notifyHome: true,
              removedLocally: true,
            };
            this.#binding = done;
            await this.#ports.save(done);
            this.#revoke(done);
          } else {
            this.#binding = null;
            await this.#ports.save(null);
          }
          return;
        }
        // Helper already stopped or disabled in Login Items: proceed to unregister.
        keyEraseUnreachable = true;
      }
    } else {
      await this.#ports.helper("stop", {}).catch(() => undefined);
    }

    try {
      await this.#ports.unregister();
    } catch (error) {
      // Even while OS unregistration is pending, still inform Home so it stops routing here.
      if (off.notifyHome && off.home && off.revision) this.#revoke(off);
      throw error;
    }

    if (off.notifyHome && off.home && off.revision) {
      const done: Extract<ExitBinding, { desired: "off" }> = {
        desired: "off",
        home: off.home,
        ...(off.ownerId ? { ownerId: off.ownerId } : {}),
        revision: off.revision,
        notifyHome: true,
        removedLocally: true,
      };
      this.#binding = done;
      await this.#ports.save(done);
      this.#revoke(done);
    } else if (options.keepOwnerOnUnreachable && keyEraseUnreachable && off.home && off.ownerId) {
      // The daemon is unregistered, but we couldn't reach it to confirm key
      // erasure: remember ownerId so a retry for the same Home reuses it.
      const retryMarker: Extract<ExitBinding, { desired: "off" }> = {
        desired: "off",
        home: off.home,
        ownerId: off.ownerId,
        removedLocally: true,
      };
      this.#binding = retryMarker;
      await this.#ports.save(retryMarker);
    } else {
      this.#binding = null;
      await this.#ports.save(null);
    }
  }

  /** User clicked "Remove Browser Exit from This Mac". Always wins, offline or stopped. */
  forget() {
    return this.#run(async () => {
      if (!this.#binding) return;
      const notifyHome =
        Boolean(this.#binding.home && this.#binding.revision) &&
        !(this.#binding.desired === "off" && this.#binding.corrupt);
      await this.#transitionOff(this.#binding, { notifyHome });
    });
  }

  /** Local removal without needing to tell Home (Home left, signed out, forgotten, or removed). */
  remove() {
    return this.#run(async () => {
      if (!this.#binding) return;
      await this.#transitionOff(this.#binding, { notifyHome: false });
    });
  }

  /** Called when this Mac leaves a Home, signs out, or forgets a slot (even if offline/stopped). */
  removeForHome(home: string) {
    this.#connections.delete(home);
    return this.#run(async () => {
      if (this.#binding?.home !== home) return;
      await this.#transitionOff(this.#binding, { notifyHome: false });
    });
  }

  disconnect(home: string, revoked = false) {
    this.#connections.delete(home);
    if (this.#binding?.home !== home) return Promise.resolve();
    clearTimeout(this.#tick);
    if (revoked) return this.removeForHome(home);
    if (this.#binding.desired !== "chosen") return Promise.resolve();
    return this.#run(() => this.#stop());
  }

  suspend() {
    this.#suspended = true;
    clearTimeout(this.#tick);
    return this.enabled ? this.#run(() => this.#stop()) : Promise.resolve();
  }

  resume() {
    this.#suspended = false;
    if (!this.#binding) return;
    if (this.#binding.desired === "off") {
      if (!this.#binding.removedLocally) void this.reconcile().catch(() => undefined);
      else if (this.#binding.notifyHome) this.#revoke(this.#binding);
      return;
    }
    void this.reconcile()
      .catch(() => undefined)
      .finally(() => this.#schedule(0));
  }

  close() {
    this.#connections.clear();
    return this.suspend();
  }
}
