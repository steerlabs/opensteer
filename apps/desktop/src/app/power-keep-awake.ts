import { readFile } from "node:fs/promises";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { z } from "zod";

export interface PowerSaveBlockerLike {
  start(type: "prevent-app-suspension" | "prevent-display-sleep"): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface PowerMonitorLike {
  isOnBatteryPower(): boolean;
  on(event: "on-ac" | "on-battery" | "resume", listener: () => void): unknown;
  removeListener(event: "on-ac" | "on-battery" | "resume", listener: () => void): unknown;
}

export interface KeepAwakePreferenceStore {
  read(): Promise<boolean>;
  write(enabled: boolean): Promise<void>;
}

const KeepAwakeFileSchema = z.object({
  version: z.literal(1),
  keepAwakeWhilePluggedIn: z.boolean(),
});

export function keepAwakePreferenceFileStore(filePath: string): KeepAwakePreferenceStore {
  return {
    async read() {
      const raw = await readFile(filePath, "utf8").catch(() => null);
      if (!raw) return false;
      try {
        const parsed = KeepAwakeFileSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data.keepAwakeWhilePluggedIn : false;
      } catch {
        return false;
      }
    },
    async write(enabled: boolean) {
      await replacePrivateFileAtomically(
        filePath,
        `${JSON.stringify({ version: 1, keepAwakeWhilePluggedIn: enabled })}\n`,
      );
    },
  };
}

/** It carries Cloud Browser traffic, or Opensteer is on its way here or away from here. */
type KeepAwakeReason = "browser-exit" | "switch-here" | "switch-away";

/**
 * Holds a macOS/Windows/Linux app-suspension power assertion while:
 *   1. "Keep this Mac awake while plugged in" is enabled, or something here lasts that a sleep
 *      would only interrupt (`KeepAwakeReason`), AND
 *   2. the computer is on AC power (never drains battery).
 *
 * Holding the assertion even while idle prevents idle sleep while plugged in so
 * agents on a Cloud Computer or phone can reach this Mac at any time.
 */
export class PowerKeepAwakeService {
  readonly #blocker: PowerSaveBlockerLike;
  readonly #monitor: PowerMonitorLike;
  readonly #store: KeepAwakePreferenceStore | undefined;
  readonly #onLog:
    | ((event: string, fields?: Readonly<Record<string, string | number | boolean>>) => void)
    | undefined;
  #enabled = false;
  readonly #reasons = new Set<KeepAwakeReason>();
  hold(reason: KeepAwakeReason, active: boolean) {
    if (active) this.#reasons.add(reason);
    else this.#reasons.delete(reason);
    this.#reconcile();
  }
  #explicitlySet = false;
  #onAcPower: boolean;
  #blockerId: number | null = null;
  #disposed = false;

  readonly #handleOnAc = () => {
    this.#onAcPower = true;
    this.#reconcile();
  };

  readonly #handleResume = () => {
    // The power source can change while asleep without an edge on wake.
    this.#onAcPower = !this.#monitor.isOnBatteryPower();
    this.#reconcile();
  };

  readonly #handleOnBattery = () => {
    this.#onAcPower = false;
    this.#reconcile();
  };

  constructor(options: {
    readonly powerSaveBlocker: PowerSaveBlockerLike;
    readonly powerMonitor: PowerMonitorLike;
    readonly store?: KeepAwakePreferenceStore;
    readonly onLog?: (
      event: string,
      fields?: Readonly<Record<string, string | number | boolean>>,
    ) => void;
  }) {
    this.#blocker = options.powerSaveBlocker;
    this.#monitor = options.powerMonitor;
    this.#store = options.store;
    this.#onLog = options.onLog;
    this.#onAcPower = !this.#monitor.isOnBatteryPower();
    this.#monitor.on("on-ac", this.#handleOnAc);
    this.#monitor.on("on-battery", this.#handleOnBattery);
    this.#monitor.on("resume", this.#handleResume);
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get holding(): boolean {
    return this.#blockerId !== null && this.#blocker.isStarted(this.#blockerId);
  }

  async load(): Promise<boolean> {
    if (!this.#store || this.#disposed) return this.#enabled;
    const persisted = await this.#store.read().catch(() => false);
    if (this.#disposed || this.#explicitlySet) return this.#enabled;
    this.#enabled = persisted;
    this.#reconcile();
    return this.#enabled;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.#disposed) return;
    this.#explicitlySet = true;
    this.#enabled = enabled;
    this.#reconcile();
    if (this.#store) {
      await this.#store.write(enabled).catch(() => undefined);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#monitor.removeListener("on-ac", this.#handleOnAc);
    this.#monitor.removeListener("on-battery", this.#handleOnBattery);
    this.#monitor.removeListener("resume", this.#handleResume);
    this.#release();
  }

  #reconcile(): void {
    const wanted = this.#enabled || this.#reasons.size > 0;
    const shouldHold = !this.#disposed && wanted && this.#onAcPower;
    if (shouldHold) {
      if (!this.holding) {
        this.#blockerId = this.#blocker.start("prevent-app-suspension");
        this.#onLog?.("desktop.power-keep-awake.started", { blockerId: this.#blockerId });
      }
    } else {
      this.#release();
    }
  }

  #release(): void {
    if (this.#blockerId === null) return;
    const id = this.#blockerId;
    this.#blockerId = null;
    if (this.#blocker.isStarted(id)) {
      this.#blocker.stop(id);
    }
    this.#onLog?.("desktop.power-keep-awake.stopped", { blockerId: id });
  }
}
