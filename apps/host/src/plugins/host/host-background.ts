import { OpensteerError, type UserId } from "@opensteer/core";
import { PluginStore } from "@opensteer/database";
import { pluginOwnerId } from "../engine-protocol.js";
import type { HostCapabilityHandlers, HostInvocation } from "./host-capabilities.js";
import type { PluginHostProcess, PluginHostState } from "./host-process.js";
import { isWake, recordHostReport, type BackgroundNotices } from "./host-reports.js";
import { type HostPlugin, type HostTools } from "./host-tools.js";
import { PluginHostError } from "./host-error.js";
import { HostWakeTimer } from "./host-wake-timer.js";

const personal = { caller: pluginOwnerId, mode: "automatic" } as const;

/** Consecutive watchdog kills during a plugin's wakes after which its wakes stop. */
export const backgroundKillLimit = 3;
export const killedMessage =
  "Background work stopped: the plugin host stopped answering during this plugin's background " +
  `work ${backgroundKillLimit} times in a row. It starts again when the plugin is published or ` +
  "a version is activated.";

const returned = new Set(["completed", "failed", "retrying", "sleeping", "waiting", "cancelled"]);

const refused = (error: unknown) =>
  error instanceof OpensteerError &&
  (error.code === "forbidden" ||
    error.reason === "context-changed" ||
    error.reason === "computer-stopped");

/** A runner acts as the plugin, with only the active build's current account links. */
export async function issueBackground(tools: HostTools, app: HostPlugin) {
  const grant = await tools.grant(app, async () => {
    await tools.options.authority.assert(personal, "background", app.id);
    await tools.check(app);
  });
  await grant.authorize();
  return tools.options.grants.issue({ ...grant, caller: null, purpose: "call" });
}

/** One wake the Home sent and has not seen settle. */
interface Waking {
  readonly build: string;
  /** Settles once the Home's request for the wake has settled and its grant is released. */
  readonly ended: Promise<void>;
  /** The earliest next wake another invocation asked for while this one ran. */
  earliest: number | null;
}

/**
 * The plugin's background work, woken by the Home alone. Each wake runs under a grant the Home
 * issues before it asks, and ends when the Home's own request settles: the worker ends the
 * invocation by its deadline, so nothing here waits on a callback from plugin code.
 */
export class HostBackground {
  readonly #tools: HostTools;
  readonly #process: Pick<PluginHostProcess, "waitForCleanup">;
  readonly #notices: BackgroundNotices;
  readonly #timer: HostWakeTimer;
  readonly #activate: (owner: UserId, plugin: string) => Promise<void>;
  readonly #waking = new Map<string, Waking>();
  /** Watchdog kills of the host while each plugin's wake ran, since one of its runs returned. */
  readonly #kills = new Map<string, number>();
  /** Wakes whose request the host's end cut short, by plugin, until the host's next state says
   * why it ended: a killed host can close the connection before its exit is seen. */
  readonly #cut = new Map<string, string>();
  #closed = false;
  constructor(options: {
    tools: HostTools;
    process: Pick<PluginHostProcess, "state" | "waitForCleanup">;
    notices: BackgroundNotices;
    /** Brings the host to the plugin's active build, unless it runs it already. */
    activate: (owner: UserId, plugin: string) => Promise<void>;
  }) {
    const { tools, process, notices } = options;
    this.#tools = tools;
    this.#activate = options.activate;
    this.#process = process;
    this.#notices = notices;
    const { client, store, onError } = tools.options;
    this.#timer = new HostWakeTimer({
      store,
      onError,
      idle: () => process.state().status === "idle",
      warm: (signal) => client.health(signal),
      wake: ({ pluginId, ownerId }, signal) => this.wake(pluginId, ownerId, signal),
    });
  }

  readonly nextWakeAt = () => this.#timer.nextWakeAt;
  /** Whether a wake the Home sent has not ended yet. */
  readonly busy = () => this.#waking.size > 0;

  async start() {
    if (!this.#closed && !this.#tools.options.authority.options.computerStopped?.())
      await this.#timer.start();
  }

  /**
   * Wakes the plugin's background work when it may run, and settles once that wake has ended:
   * false when it may not run now. A wake already running is joined, not repeated.
   */
  async wake(plugin: string, owner: UserId, signal?: AbortSignal): Promise<boolean> {
    const { authority, client, store, onError } = this.#tools.options;
    if (authority.options.computerStopped?.()) return false;
    const app = (await this.#tools.plugins(owner)).find((a) => a.id === plugin);
    if (!app || !(await this.#allowed(plugin, signal))) return false;
    // A committed build the host does not run yet, because its activation failed or is still
    // running, is taken up first: activation is idempotent, and a failure backs the wake off.
    await this.#activate(owner, plugin);
    signal?.throwIfAborted();
    // The plugin, its access or the computer can change before the grant: then it may not run now.
    const issued = await issueBackground(this.#tools, app).catch((error: unknown) => {
      if (refused(error)) return null;
      throw error;
    });
    if (!issued) return false;
    const running = this.#waking.get(plugin);
    if (running) {
      issued.release();
      await running.ended;
      return true;
    }
    const ended = Promise.withResolvers<void>();
    const waking: Waking = { build: app.host.build, ended: ended.promise, earliest: null };
    this.#waking.set(plugin, waking);
    try {
      // Stop can arrive while authorization or account selection is waiting.
      if (signal?.aborted || authority.options.computerStopped?.()) return false;
      await client.wake(plugin, app.host.build, issued.invocation.id);
      this.#cut.delete(plugin);
      return true;
    } catch (error) {
      if (error instanceof PluginHostError && error.kind === "interrupted")
        this.#cut.set(plugin, app.host.build);
      throw error;
    } finally {
      issued.release();
      this.#waking.delete(plugin);
      ended.resolve();
      // A runner's report replaces the plugin's next wake; work queued meanwhile must not be lost.
      if (waking.earliest !== null)
        await store
          .wakeBy(plugin, waking.build, new Date(waking.earliest))
          .catch((error: unknown) => onError(error));
    }
  }

  /** Brings the host to a version the registry committed. The commit recorded its first wake,
   * which the clock now sees: once the host runs the build, back-off and kills counted against
   * the build before start again; if it cannot yet, that wake finishes the activation. */
  async activated<T>(plugin: string, activate: () => Promise<T>): Promise<T> {
    let activated;
    try {
      activated = await activate();
    } catch (error) {
      await this.#timer.refresh();
      throw error;
    }
    this.#kills.delete(plugin);
    await this.#timer.refresh(plugin);
    return activated;
  }

  async changed(plugin: string) {
    await this.#timer.refresh(plugin);
    const waking = this.#waking.get(plugin);
    if (!waking) return;
    const { authority, store } = this.#tools.options;
    const current = await new PluginStore(store.database).activeHost(
      await authority.options.owner(),
      plugin,
    );
    if (current?.host.build !== waking.build || !(await this.#allowed(plugin)))
      await this.#stop(plugin);
  }

  async #allowed(plugin: string, signal?: AbortSignal) {
    const { authority } = this.#tools.options;
    return (await authority.authorize({ ...personal, operation: "background", plugin }, signal))
      .allowed;
  }

  report: HostCapabilityHandlers["/report"] = async ({ input }) => {
    const { plugin, build, report, source } = input;
    const waking = this.#waking.get(plugin);
    // Only a run of its own that returned shows the plugin's background work can end; a wake
    // that merely skipped or rescheduled slots proves nothing about the code that blocked.
    if (isWake(source) && report.batch?.runs?.some((run) => returned.has(run.status)))
      this.#kills.delete(plugin);
    if (waking?.build === build && !isWake(source) && report.nextWakeAt !== null)
      waking.earliest = Math.min(waking.earliest ?? Infinity, report.nextWakeAt);
    if (await recordHostReport(this.#tools.options.store, this.#notices, input)) {
      const failed =
        !!report.status.failure ||
        !!report.batch?.runs?.some((run) => run.status === "retrying" || run.status === "failed");
      await this.#timer.reported(plugin, report.nextWakeAt, isWake(source), failed);
    }
    return { ok: true };
  };

  /** An invocation stored work that is due now: wake the plugin soon, after a running wake. */
  queued = async ({ invocation }: { readonly invocation: HostInvocation }) => {
    const { plugin, build } = invocation;
    const waking = this.#waking.get(plugin);
    if (waking?.build === build) waking.earliest = Date.now();
    else if (await this.#tools.options.store.wakeBy(plugin, build, new Date()))
      await this.#timer.refresh();
    return { ok: true as const };
  };

  /** The watchdog killed a host that stopped answering. Every plugin whose wake was running
   * counts one kill; their wakes fail and back off, and enough kills in a row stop them. */
  hostChanged(state: PluginHostState) {
    const cut = new Map(this.#cut);
    this.#cut.clear();
    if (!state.unresponsive) return;
    for (const [plugin, { build }] of this.#waking) cut.set(plugin, build);
    for (const [plugin, build] of cut) {
      const kills = (this.#kills.get(plugin) ?? 0) + 1;
      this.#kills.set(plugin, kills);
      if (kills < backgroundKillLimit) continue;
      this.#kills.delete(plugin);
      void this.#tools.options.store
        .stopBackground(plugin, build, killedMessage)
        .then((stopped) => {
          if (stopped) this.#notices.pluginChanged(stopped, { pluginIds: [plugin] });
          return this.#timer.refresh();
        })
        .catch((error: unknown) => this.#tools.options.onError(error));
    }
  }

  /** Stops the plugin's running wake and waits until the Home's request for it has ended. */
  async #stop(plugin: string, signal?: AbortSignal) {
    const waking = this.#waking.get(plugin);
    if (!waking) return;
    // The worker waits for the runner within its stop grace. A host that cannot answer has
    // ended the wake's own request, or will at its deadline.
    await this.#tools.options.client.stopWake(plugin, signal).catch(() => {});
    if (!signal) return waking.ended;
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      await Promise.race([waking.ended, aborted.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** Stop closes admission before waiting. Sleeping work stays stored in the
   * plugin. With no admitted runner we need only proof of process cleanup. */
  async agentWork(stopped: boolean, signal?: AbortSignal) {
    if (!stopped) {
      await this.start();
      return !this.#closed;
    }
    this.#timer.stop();
    await Promise.all([...this.#waking.keys()].map((plugin) => this.#stop(plugin, signal)));
    await this.#process.waitForCleanup();
    return !this.busy();
  }

  close() {
    this.#closed = true;
    this.#timer.stop();
  }
}
