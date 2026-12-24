import { randomUUID } from "node:crypto";
import { OpensteerError, type DeviceId } from "@opensteer/core";
import {
  BrowserExitViewSchema,
  currentBrowserExit,
  BrowserExitTargetSchema,
  type BrowserExitView,
} from "@opensteer/control-plane-protocol/browser-exit";
import type { RunnerIdentity, RunnerRegistry } from "@opensteer/orchestration";
import type {
  ExitReport,
  HostApiCommand,
  MachineListSummary,
  DeviceCapability,
} from "@opensteer/protocol";
import type { HostedAccount } from "./hosted-home.js";
import type { HostedCatalog } from "./hosted-catalog.js";

type Command = Extract<
  HostApiCommand,
  { type: "device.exit.enable" | "device.exit.disable" | "browser.exit.set" }
>;
function eligible(identity: RunnerIdentity | undefined): identity is RunnerIdentity {
  return (
    !!identity &&
    identity.runnerKind === "local" &&
    identity.device?.platform === "macos" &&
    identity.device.form !== "phone" &&
    identity.capabilities.includes("browser-exit-v1")
  );
}
const unavailable = () =>
  new OpensteerError({
    code: "conflict",
    message: "Check the computer’s approval and current Cloud Browser exit.",
  });
const refreshMs = 20_000;
const proofLeadMs = 5_000;

// Account owns the durable setting. Local approval is good for one request on
// one live Runner connection. No target or key enters the cache or the client.
export class BrowserExits {
  readonly #account: Pick<HostedAccount, "call">;
  readonly #runners: Pick<
    RunnerRegistry,
    "identityForRunner" | "isCurrentConnection" | "isRunnerAsleep" | "sendBrowserExit"
  >;
  readonly #catalog: Pick<HostedCatalog, "browserId" | "runnerId" | "store">;
  readonly #changed: () => void;
  readonly #pending = new Map<
    string,
    { id: string; connection: string; revision: number; expires: number }
  >();
  #refreshTimer: ReturnType<typeof setTimeout> | undefined;
  #pendingTimer: ReturnType<typeof setTimeout> | undefined;
  #view: BrowserExitView | undefined;
  #expiry: ReturnType<typeof setTimeout> | undefined;
  #attemptedAt = 0;
  #reading = false;
  #closed = false;
  #epoch = 0;
  constructor(
    account: Pick<HostedAccount, "call">,
    catalog: Pick<HostedCatalog, "browserId" | "runnerId" | "store">,
    runners: RunnerRegistry,
    changed: () => void,
  ) {
    this.#account = account;
    this.#catalog = catalog;
    this.#runners = runners;
    this.#changed = changed;
    void this.refresh();
  }
  close() {
    this.#closed = true;
    clearTimeout(this.#refreshTimer);
    clearTimeout(this.#pendingTimer);
    clearTimeout(this.#expiry);
    this.#refreshTimer = undefined;
    this.#pendingTimer = undefined;
    this.#expiry = undefined;
    this.#pending.clear();
    this.#epoch++;
  }
  // Account has no push signal for exit changes from another device or the
  // browser controller. Keep the 20 s refresh only while a device exit is
  // enabled, enrolling, selected, switching, pending approval, carrying a
  // verified proof, or not yet loaded; when idle, refresh on use after 20 s.
  #needsPolling() {
    if (this.#closed) return false;
    if (!this.#view || this.#pending.size > 0) return true;
    const { selected, devices, switching, observation } = this.#view;
    return (
      selected.kind === "device" ||
      switching === true ||
      observation?.verified === true ||
      observation?.unconfirmed === true ||
      devices.some((d) => d.enabled || d.enrolling)
    );
  }
  #scheduleRefresh() {
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = undefined;
    if (!this.#needsPolling()) return;
    let delayMs = refreshMs;
    const proof = this.#view?.observation;
    if (proof?.verified && proof.expiresAt) {
      const until = proof.expiresAt - Date.now();
      if (until > 0) delayMs = Math.min(delayMs, Math.max(1_000, until - proofLeadMs));
    }
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = undefined;
      void this.refresh();
    }, delayMs);
    this.#refreshTimer.unref();
  }
  #schedulePendingExpiry() {
    clearTimeout(this.#pendingTimer);
    this.#pendingTimer = undefined;
    if (this.#closed || !this.#pending.size) return;
    let earliest = Infinity;
    for (const p of this.#pending.values()) earliest = Math.min(earliest, p.expires);
    this.#pendingTimer = setTimeout(
      () => {
        this.#pendingTimer = undefined;
        if (this.#closed) return;
        const now = Date.now();
        let expired = false;
        for (const [id, p] of this.#pending)
          if (p.expires <= now) {
            this.#pending.delete(id);
            expired = true;
          }
        if (expired) this.#changed();
        this.#schedulePendingExpiry();
        this.#scheduleRefresh();
      },
      Math.max(0, earliest - Date.now()),
    );
    this.#pendingTimer.unref();
  }
  #refreshIfStale() {
    if (
      this.#closed ||
      this.#reading ||
      !this.#attemptedAt ||
      Date.now() - this.#attemptedAt < refreshMs
    )
      return;
    void this.refresh();
  }
  noteMainBrowserOpened() {
    if (!this.#closed && this.#view?.mutable) void this.refresh();
  }
  get view() {
    this.#refreshIfStale();
    return this.#view && currentBrowserExit(this.#view, Date.now());
  }
  #publish(view: BrowserExitView) {
    clearTimeout(this.#expiry);
    this.#expiry = undefined;
    this.#view = currentBrowserExit(view, Date.now());
    const proof = this.#view.observation;
    if (proof?.verified && proof.expiresAt) {
      this.#expiry = setTimeout(
        () => {
          if (!this.#closed && this.#view) this.#publish(this.#view);
        },
        Math.max(0, proof.expiresAt - Date.now()),
      );
      this.#expiry.unref();
    }
    this.#changed();
  }
  async refresh() {
    if (this.#reading || this.#closed) return;
    this.#reading = true;
    this.#attemptedAt = Date.now();
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = undefined;
    const epoch = this.#epoch;
    try {
      const view = BrowserExitViewSchema.parse(
        await this.#account.call("exit/read", { browserId: this.#catalog.browserId }),
      );
      if (view.browserId !== this.#catalog.browserId) return;
      for (const [id, p] of this.#pending)
        if (p.expires <= Date.now()) {
          this.#pending.delete(id);
          this.#changed();
        }
      this.#schedulePendingExpiry();
      for (const d of view.devices) {
        const runnerId = await this.#catalog.store.getDeviceSelfRunnerId(d.deviceId);
        if (!runnerId) {
          if (d.enabled || d.enrolling)
            await this.#account.call("device/remove", {
              browserId: view.browserId,
              deviceId: d.deviceId,
              expectedRevision: d.revision,
            });
          continue;
        }
        if (
          view.selected.kind === "device" &&
          view.selected.deviceId === d.deviceId &&
          d.enabled &&
          view.selected.revision === d.revision
        ) {
          if (this.#runners.isRunnerAsleep(runnerId)) view.health = "asleep";
          else if (!this.#runners.identityForRunner(runnerId)) view.health = "offline";
        }
      }
      if (epoch === this.#epoch && JSON.stringify(view) !== JSON.stringify(this.#view)) {
        this.#publish(view);
      }
    } catch {
      if (!this.#closed && epoch === this.#epoch && this.#view?.health === "carrying")
        this.#publish({ ...this.#view, health: "waiting" });
    } finally {
      this.#reading = false;
      this.#attemptedAt = Date.now();
      if (epoch !== this.#epoch && !this.#closed) void this.refresh();
      else this.#scheduleRefresh();
    }
  }
  #invalidate() {
    this.#epoch++;
    if (this.#view?.health === "carrying") this.#publish({ ...this.#view, health: "waiting" });
    else this.#changed();
    void this.refresh();
  }
  project<T extends Pick<MachineListSummary, "id" | "selfRunnerId" | "capabilities">>(
    machine: T,
  ): T {
    this.#refreshIfStale();
    const id = machine.selfRunnerId;
    if (!id || id === this.#catalog.runnerId) return machine;
    const runner = this.#runners.identityForRunner(id);
    const d = this.#view?.devices.find((d) => d.deviceId === machine.id);
    if (!eligible(runner) && !d?.enabled && !d?.enrolling) return machine;
    const pending = this.#pending.has(machine.id);
    const allowed = !!d?.enabled;
    const reason: DeviceCapability["reason"] = pending
      ? { kind: "permission-required" }
      : !allowed
        ? { kind: "access-off" }
        : this.#runners.isRunnerAsleep(id)
          ? { kind: "driver-asleep" }
          : !runner
            ? { kind: "driver-offline" }
            : !d?.online
              ? { kind: "helper-unavailable" }
              : null;
    const entry: DeviceCapability = {
      id: "browser-exit",
      name: "Browser exit",
      allowed,
      revocable: allowed,
      state: reason === null ? "ready" : allowed || pending ? "unavailable" : "disabled",
      reason,
    };
    return { ...machine, capabilities: [...(machine.capabilities ?? []), entry] };
  }
  async command(command: Command) {
    const { browserId } = this.#catalog;
    if (command.browserId !== browserId) throw unavailable();
    if (command.type === "browser.exit.set") {
      const { expectedVersion, setting } = command;
      try {
        await this.#account.call("exit/set", {
          browserId,
          expectedVersion,
          setting,
          ...(command.applyNow ? { applyNow: true } : {}),
        });
      } finally {
        this.#invalidate();
      }
      return;
    } else {
      const { deviceId, expectedRevision } = command;
      const runnerId = await this.#catalog.store.getDeviceSelfRunnerId(deviceId);
      const runner = runnerId ? this.#runners.identityForRunner(runnerId) : undefined;
      if (command.type === "device.exit.enable") {
        if (!eligible(runner) || runner.runnerId === this.#catalog.runnerId || !this.#view)
          throw unavailable();
        const current = this.#view.devices.find((d) => d.deviceId === deviceId);
        if (
          this.#pending.has(deviceId) ||
          current?.enabled ||
          current?.enrolling ||
          (current?.revision ?? 0) !== expectedRevision
        )
          throw unavailable();
        const pending = {
          id: randomUUID(),
          connection: runner.connectionId,
          revision: expectedRevision + 1,
          expires: Date.now() + 120000,
        };
        this.#pending.set(deviceId, pending);
        this.#schedulePendingExpiry();
        if (
          !(await this.#runners.sendBrowserExit(runner, {
            op: "enable",
            requestId: pending.id,
            revision: pending.revision,
          }))
        ) {
          this.#pending.delete(deviceId);
          this.#schedulePendingExpiry();
          throw unavailable();
        }
      } else {
        this.#pending.delete(deviceId);
        this.#schedulePendingExpiry();
        try {
          await this.#account.call("device/remove", { browserId, deviceId, expectedRevision });
        } finally {
          // Stop sharing locally even if the fleet must retry a binding race.
          if (runner)
            await this.#runners
              .sendBrowserExit(runner, { op: "remove", revision: expectedRevision })
              .catch(() => false);
          this.#invalidate();
        }
        return;
      }
    }
    this.#invalidate();
  }
  async report(identity: RunnerIdentity, report: ExitReport) {
    if (!eligible(identity) || identity.runnerId === this.#catalog.runnerId) return;
    const { browserId, store } = this.#catalog;
    const deviceId: DeviceId | null = await store.getSelfDeviceId(identity.runnerId);
    if (!deviceId || !this.#runners.isCurrentConnection(identity)) return;
    if (report.op === "revoked") {
      await this.#account.call("device/remove", {
        browserId,
        deviceId,
        expectedRevision: report.revision,
      });
      await this.#runners.sendBrowserExit(identity, { op: "remove", revision: report.revision });
      this.#invalidate();
      return;
    }
    if (report.op !== "beat") {
      const pending = this.#pending.get(deviceId);
      if (
        !pending ||
        pending.id !== report.requestId ||
        pending.connection !== identity.connectionId ||
        pending.expires <= Date.now()
      )
        return;
      this.#pending.delete(deviceId);
      this.#schedulePendingExpiry();
      try {
        if (report.op === "enrol")
          await this.#account.call("device", {
            browserId,
            deviceId,
            publicKey: report.publicKey,
            expectedRevision: pending.revision - 1,
          });
      } finally {
        this.#invalidate();
      }
      return;
    }
    const { revision, up, sequence } = report;
    const d = this.#view?.devices.find((d) => d.deviceId === deviceId);
    if (d && (!d.enabled || d.revision !== revision) && d.revision >= revision) {
      if (!d.enabled && !d.enrolling)
        await this.#runners.sendBrowserExit(identity, { op: "remove", revision });
      return;
    }
    const result = await this.#account.call("device/beat", { browserId, deviceId, revision, up });
    const target = BrowserExitTargetSchema.parse((result as { target: unknown }).target);
    if (target.active && target.browserId !== browserId) return;
    if (
      !this.#runners.isCurrentConnection(identity) ||
      (await store.getSelfDeviceId(identity.runnerId)) !== deviceId
    )
      return;
    await this.#runners.sendBrowserExit(identity, { op: "target", revision, sequence, target });
    if (!d?.online || d.up !== up) void this.refresh();
  }
}
