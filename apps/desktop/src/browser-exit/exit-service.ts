import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ExitControl, ExitReport } from "@opensteer/protocol";
import { HelperOwnerConflict, type HelperCall } from "./helper.js";

export const ExitBindingSchema = z.strictObject({
  home: z.string(),
  ownerId: z.uuid(),
  revision: z.int().positive(),
  removing: z.boolean().optional(),
  notifyHome: z.boolean().optional(),
  keyRemoved: z.boolean().optional(),
  forgotten: z.boolean().optional(),
});
type ExitBinding = z.infer<typeof ExitBindingSchema>;
interface Ports {
  helper: HelperCall;
  hold: (active: boolean) => void;
  approve: () => Promise<boolean>;
  unregister: () => Promise<void>;
  save: (binding: ExitBinding | null) => Promise<void>;
}
type Send = (report: ExitReport) => void;

// Only Desktop main can cross this boundary. Persist the local consent binding,
// never a peer address, relay token, target or private key.
export class BrowserExitService {
  readonly #ports: Ports;
  readonly #connections = new Map<string, Send>();
  #binding: ExitBinding | null;
  #tick: ReturnType<typeof setTimeout> | undefined;
  #expires: ReturnType<typeof setTimeout> | undefined;
  #last: { sequence: number; start: number; mono: number } | undefined;
  #sequence = 0;
  #suspended = false;
  #queue = Promise.resolve();
  constructor(ports: Ports, binding: ExitBinding | null = null) {
    this.#ports = ports;
    this.#binding = binding;
  }
  get enabled() {
    return !!this.#binding && !this.#binding.forgotten;
  }
  #run(effect: () => Promise<void>) {
    const run = this.#queue.then(effect);
    this.#queue = run.catch(() => undefined);
    return run;
  }
  connect(home: string, send: Send) {
    this.#connections.set(home, send);
    if (this.#binding?.home === home) {
      if (this.#binding.forgotten) this.#revoke(this.#binding);
      else if (this.#binding.removing) void this.remove().catch(() => undefined);
      else this.#schedule(0);
    }
  }
  #revoke(binding: ExitBinding) {
    clearTimeout(this.#tick);
    const send = this.#connections.get(binding.home);
    if (!send || this.#binding !== binding || this.#suspended) return;
    this.#tick = setTimeout(() => this.#revoke(binding), 20000);
    this.#tick.unref();
    send({ op: "revoked", revision: binding.revision });
  }
  #schedule(ms: number) {
    clearTimeout(this.#tick);
    const binding = this.#binding;
    if (
      !binding ||
      binding.forgotten ||
      binding.removing ||
      this.#suspended ||
      !this.#connections.has(binding.home)
    )
      return;
    this.#tick = setTimeout(
      () =>
        void this.#run(async () => {
          if (this.#binding !== binding || this.#suspended || binding.removing) return;
          const status = await this.#ports.helper("status").catch(() => null);
          const safe = !!(
            status?.publicKey &&
            status.leaseSupported &&
            status.keyRemovalSupported &&
            !status.keyRemovalPending
          );
          const up = !!(
            safe &&
            status?.state === "up" &&
            status.tunnelUp &&
            status.safety?.failClosed &&
            status.safety.antiLanActive &&
            status.safety.rulesVerified
          );
          if (!up) this.#ports.hold(false);
          const send = this.#connections.get(binding.home);
          if (safe && send && !this.#suspended && this.#binding === binding) {
            this.#last = { sequence: ++this.#sequence, start: Date.now(), mono: performance.now() };
            send({ op: "beat", sequence: this.#sequence, revision: binding.revision, up });
          }
          this.#schedule(status?.state === "degraded" ? 2000 : 20000);
        }).catch(() => this.#schedule(20000)),
      ms,
    );
    this.#tick.unref();
  }
  control(home: string, control: ExitControl) {
    const send = this.#connections.get(home);
    if (!send) return Promise.resolve();
    return this.#run(async () => {
      if (this.#connections.get(home) !== send || this.#suspended) return;
      const ports = this.#ports;
      if (control.op === "enable") {
        try {
          if (
            this.#binding &&
            (this.#binding.home !== home || this.#binding.forgotten || this.#binding.removing)
          )
            throw new Error("busy");
          if (!(await ports.approve()) || this.#connections.get(home) !== send || this.#suspended)
            throw new Error("declined");
          const status = await ports.helper("status");
          if (!status.leaseSupported || !status.keyRemovalSupported || status.keyRemovalPending)
            throw new Error("unavailable");
          const binding = {
            home,
            ownerId: this.#binding?.ownerId ?? randomUUID(),
            revision: control.revision,
          };
          if (!this.#binding && status.publicKey) throw new Error("already enrolled");
          // A lost reply must leave enough information to retry with the same owner.
          const previous = this.#binding;
          await ports.save(binding);
          this.#binding = binding;
          const { publicKey } = await ports
            .helper("key", { ownerId: binding.ownerId })
            .catch(async (error: unknown) => {
              if (error instanceof HelperOwnerConflict) {
                this.#binding = previous;
                await ports.save(previous);
              }
              throw error;
            });
          if (this.#connections.get(home) === send && !this.#suspended) {
            send({ op: "enrol", publicKey, requestId: control.requestId });
            this.#schedule(1000);
          }
        } catch {
          send({ op: "declined", requestId: control.requestId });
        }
        return;
      }
      const b = this.#binding;
      if (!b || b.home !== home || b.revision !== control.revision) return;
      if (control.op === "remove") {
        if (b.forgotten) {
          await ports.save(null);
          clearTimeout(this.#tick);
          this.#binding = null;
        } else await this.#remove(b);
        return;
      }
      const issued = this.#last;
      if (!issued || issued.sequence !== control.sequence || b.removing || b.forgotten) return;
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
        if (this.#suspended || this.#connections.get(home) !== send) return this.#stop();
        const up = !!(
          status.state === "up" &&
          status.tunnelUp &&
          status.safety?.failClosed &&
          status.safety.antiLanActive &&
          status.safety.rulesVerified &&
          status.target?.effective?.peerPublicKey === t.peerPublicKey
        );
        ports.hold(up);
        clearTimeout(this.#expires);
        this.#expires = setTimeout(
          () => ports.hold(false),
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
    this.#ports.hold(false);
    if (this.#binding && !this.#binding.keyRemoved && !this.#binding.forgotten)
      await this.#ports.helper("target/remove", {});
  }
  async #remove(b: ExitBinding, offline = !!b.notifyHome) {
    if (b.forgotten) return;
    clearTimeout(this.#tick);
    this.#binding = { ...b, removing: true, notifyHome: offline };
    await this.#ports.save(this.#binding);
    this.#last = undefined;
    clearTimeout(this.#expires);
    this.#ports.hold(false);
    // Key removal itself verifies rollback, even if the prior target removal failed.
    if (!b.keyRemoved) {
      await this.#ports.helper("key/remove", {});
      // A clean stop exits the process. A retry after this point cannot require its socket.
      this.#binding = { ...this.#binding, keyRemoved: true };
      await this.#ports.save(this.#binding);
      await this.#ports.helper("stop", {});
    }
    await this.#ports.unregister();
    this.#binding = offline
      ? { home: b.home, revision: b.revision, ownerId: b.ownerId, forgotten: true }
      : null;
    await this.#ports.save(this.#binding);
    if (this.#binding?.forgotten) this.#revoke(this.#binding);
  }
  forget() {
    return this.#run(async () => {
      if (this.#binding) await this.#remove(this.#binding, true);
    });
  }
  remove() {
    return this.#run(async () => {
      if (this.#binding) await this.#remove(this.#binding);
    });
  }
  disconnect(home: string, revoked = false) {
    this.#connections.delete(home);
    if (this.#binding?.home !== home) return Promise.resolve();
    clearTimeout(this.#tick);
    if (this.#binding.forgotten) return Promise.resolve();
    return revoked ? this.remove() : this.#run(() => this.#stop());
  }
  suspend() {
    this.#suspended = true;
    clearTimeout(this.#tick);
    return this.enabled ? this.#run(() => this.#stop()) : Promise.resolve();
  }
  resume() {
    this.#suspended = false;
    if (this.#binding?.forgotten) this.#revoke(this.#binding);
    else this.#schedule(0);
  }
  close() {
    this.#connections.clear();
    return this.suspend();
  }
}
