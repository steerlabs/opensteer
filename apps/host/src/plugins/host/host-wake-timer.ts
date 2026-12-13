import type { PluginHostStore } from "@opensteer/database";

type WakeStore = Pick<PluginHostStore, "nextWakeAt" | "due">;
type Due = Awaited<ReturnType<WakeStore["due"]>>[number];

const leadMs = 15_000;
/** Consecutive failed wakes of one plugin push its next wake back: 5 s, 10 s, … 5 minutes. */
const wakeRetryMs = (failures: number) => Math.min(300_000, 5_000 * 2 ** (failures - 1));
const retryMs = wakeRetryMs(1);

/** The only clock for plugin background work. The plugin decides when it is next due (its
 * reports, mirrored in the store); this sends one wake per due plugin at a time, and backs off
 * a plugin whose wakes fail. A wake ends when its own request settles. */
export class HostWakeTimer {
  readonly options: {
    store: WakeStore;
    idle: () => boolean;
    warm: (signal: AbortSignal) => Promise<unknown>;
    /** Wakes the plugin; false when it may not run now. Settles when the wake has ended. */
    wake: (due: Due, signal: AbortSignal) => Promise<boolean>;
    /** Whether the plugin's next wake must run with no other wake beside it. */
    alone: (plugin: string) => boolean;
    onError: (error: unknown) => void;
  };
  readonly #deferred = new Map<string, number>();
  /** Wakes in flight. `settled`: a report or a reset already decided what comes next. */
  readonly #sending = new Map<string, { settled: boolean }>();
  readonly #failures = new Map<string, number>();
  /** Set while a wake that must run alone waits for the others to end, or runs. */
  #held = false;
  #warmed: number | undefined;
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

  /** Sends no more wakes. Wakes in flight end on their own. */
  stop() {
    this.#generation++;
    clearTimeout(this.#timer);
    this.#lifetime?.abort();
    this.#lifetime = undefined;
    this.#next = null;
    this.#deferred.clear();
    this.#failures.clear();
    this.#held = false;
    this.#warmed = undefined;
  }

  /** A new build or a changed permission: forget the plugin's back-off. */
  reset(plugin: string) {
    this.#deferred.delete(plugin);
    this.#failures.delete(plugin);
    const sending = this.#sending.get(plugin);
    if (sending) sending.settled = true;
  }

  #failed(plugin: string) {
    const failures = (this.#failures.get(plugin) ?? 0) + 1;
    this.#failures.set(plugin, failures);
    this.#deferred.set(plugin, Date.now() + wakeRetryMs(failures));
  }

  /** A report naming a real future retry always wins. A broken start or a
   * failed delivery still naming the past must not monopolize the clock. */
  reported(plugin: string, next: number | null, runner: boolean, failed: boolean) {
    const sending = this.#sending.get(plugin);
    if (runner && sending) sending.settled = true;
    if (next === null || next > Date.now()) {
      this.#deferred.delete(plugin);
      this.#failures.delete(plugin);
    } else if (failed) this.#failed(plugin);
    else if (runner) {
      this.#failures.delete(plugin);
      this.#deferred.set(plugin, Date.now() + 250);
    }
    return this.refresh();
  }

  #excluded() {
    return [...this.#sending.keys(), ...this.#deferred.keys()];
  }

  async refresh(changed?: string) {
    if (changed) this.reset(changed);
    const signal = this.#lifetime?.signal;
    if (!signal) return;
    const generation = ++this.#generation;
    clearTimeout(this.#timer);
    // The end of the last wake in flight refreshes again.
    if (this.#held && this.#sending.size > 0) return;
    this.#held = false;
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
      const ready = due.filter(
        ({ pluginId }) => !this.#sending.has(pluginId) && !this.#deferred.has(pluginId),
      );
      const alone = ready.find(({ pluginId }) => this.options.alone(pluginId));
      if (alone) this.#held = true;
      for (const item of alone ? (this.#sending.size ? [] : [alone]) : ready) {
        const id = item.pluginId;
        const sending = { settled: false };
        this.#sending.set(id, sending);
        void this.options
          .wake(item, signal)
          .then((sent) => {
            if (signal.aborted || sending.settled) return;
            // A wake that ended without its runner's report failed like any other.
            if (sent) this.#failed(id);
            else this.#deferred.set(id, Infinity);
          })
          .catch((error: unknown) => {
            if (signal.aborted) return;
            this.options.onError(error);
            if (!sending.settled) this.#failed(id);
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
