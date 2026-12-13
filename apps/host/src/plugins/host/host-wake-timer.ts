import { wakeRetryMs } from "@opensteer/plugin-host/protocol";
import type { PluginHostStore } from "@opensteer/database";

type WakeStore = Pick<PluginHostStore, "nextWakeAt" | "due">;
type Due = Awaited<ReturnType<WakeStore["due"]>>[number];

const leadMs = 15_000;
const retryMs = wakeRetryMs(1);

/** One clock for the Home. Only the plugin can advance a schedule or decide
 * which work survived downtime. Send one wake per due plugin, never per slot. */
export class HostWakeTimer {
  readonly options: {
    store: WakeStore;
    idle: () => boolean;
    warm: (signal: AbortSignal) => Promise<unknown>;
    wake: (due: Due, signal: AbortSignal) => Promise<boolean>;
    onError: (error: unknown) => void;
  };
  readonly #deferred = new Map<string, number>();
  readonly #sending = new Map<string, { reported: boolean }>();
  #warmed: number | undefined;
  readonly #running = new Map<string, { reported: boolean }>();
  readonly #failures = new Map<string, number>();
  #generation = 0;
  #timer: NodeJS.Timeout | undefined;
  #lifetime: AbortController | undefined;
  #next: number | null = null;

  constructor(options: HostWakeTimer["options"]) {
    this.options = options;
  }

  get nextWakeAt() {
    return this.#next;
  }

  async start() {
    this.#lifetime ??= new AbortController();
    await this.refresh();
  }

  stop() {
    this.#generation++;
    clearTimeout(this.#timer);
    this.#lifetime?.abort();
    this.#lifetime = undefined;
    this.#next = null;
    this.#deferred.clear();
    this.#failures.clear();
    this.#warmed = undefined;
  }

  available(plugin: string) {
    return (
      this.#lifetime !== undefined &&
      !this.#running.has(plugin) &&
      (this.#deferred.get(plugin) ?? 0) <= Date.now()
    );
  }

  began(plugin: string) {
    this.#running.set(plugin, { reported: false });
  }

  reset(plugin: string) {
    this.#deferred.delete(plugin);
    this.#failures.delete(plugin);
  }

  #failed(plugin: string) {
    const failures = (this.#failures.get(plugin) ?? 0) + 1;
    this.#failures.set(plugin, failures);
    this.#deferred.set(plugin, Date.now() + wakeRetryMs(failures));
  }

  ended(plugin: string) {
    if (this.#lifetime && this.#running.get(plugin)?.reported === false) this.#failed(plugin);
    this.#running.delete(plugin);
    return this.refresh();
  }

  /** A report naming a real future retry always wins. A broken start or a
   * failed delivery still naming the past must not monopolize the clock. */
  reported(plugin: string, next: number | null, runner: boolean, failed: boolean) {
    const sending = this.#sending.get(plugin);
    if (runner) {
      if (sending) sending.reported = true;
      const running = this.#running.get(plugin);
      if (running) running.reported = true;
    }
    if (next === null || next > Date.now()) this.reset(plugin);
    else if (failed) this.#failed(plugin);
    else if (runner) {
      this.#failures.delete(plugin);
      this.#deferred.set(plugin, Date.now() + 250);
    }
    return this.refresh();
  }

  #excluded() {
    return [...this.#running.keys(), ...this.#sending.keys(), ...this.#deferred.keys()];
  }

  async refresh(changed?: string) {
    if (changed) this.reset(changed);
    const signal = this.#lifetime?.signal;
    if (!signal) return;
    const generation = ++this.#generation;
    clearTimeout(this.#timer);
    try {
      const next = await this.options.store.nextWakeAt(this.#excluded());
      if (generation !== this.#generation) return;
      let at = next?.getTime() ?? Infinity;
      for (const time of this.#deferred.values()) at = Math.min(at, time);
      this.#next = Number.isFinite(at) ? at : null;
      if (this.#next === null) return;
      const warm = this.options.idle() && at !== this.#warmed && at > Date.now();
      const delay = at - Date.now() - (warm ? leadMs : 0);
      this.#timer = setTimeout(
        () => {
          void this.#tick(signal, at, warm).catch((error: unknown) => this.#retry(signal, error));
        },
        Math.max(0, Math.min(2_147_483_647, delay)),
      ).unref();
    } catch (error) {
      if (generation === this.#generation) this.#retry(signal, error);
    }
  }

  #retry(signal: AbortSignal, error: unknown) {
    if (signal.aborted) return;
    this.options.onError(error);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.refresh(), retryMs).unref();
  }

  async #tick(signal: AbortSignal, at: number, warm: boolean) {
    if (signal.aborted) return;
    if (warm && at > Date.now() && at - Date.now() <= leadMs) {
      this.#warmed = at;
      await this.options.warm(signal);
    }
    if (signal.aborted) return;
    const now = Date.now();
    for (const [id, time] of this.#deferred) if (time <= now) this.#deferred.delete(id);
    if (at <= now) {
      const due = await this.options.store.due(new Date(now), this.#excluded());
      if (signal.aborted) return;
      for (const item of due) {
        const id = item.pluginId;
        if (this.#sending.has(id) || !this.available(id)) continue;
        const delivery = { reported: false };
        this.#sending.set(id, delivery);
        void this.options
          .wake(item, signal)
          .then((sent) => {
            if (signal.aborted || delivery.reported || this.#deferred.has(id)) return;
            this.#deferred.set(id, sent ? Date.now() + retryMs : Infinity);
          })
          .catch((error: unknown) => {
            if (signal.aborted) return;
            this.options.onError(error);
            if (!this.#deferred.has(id)) this.#failed(id);
          })
          .finally(() => {
            this.#sending.delete(id);
            void this.refresh();
          });
      }
    }
    await this.refresh();
  }
}
