import { OpensteerError, type UserId } from "@opensteer/core";
import { PluginStore } from "@opensteer/database";
import { pluginOwnerId } from "../engine-protocol.js";
import type { HostCapabilityHandlers, HostInvocation } from "./host-capabilities.js";
import type { PluginHostProcess, PluginHostState } from "./host-process.js";
import { isWake, recordHostReport, type BackgroundNotices } from "./host-reports.js";
import { type HostPlugin, type HostTools } from "./host-tools.js";
import { HostWakeTimer } from "./host-wake-timer.js";

const personal = { caller: pluginOwnerId, mode: "automatic" } as const;

/** Watchdog kills while a plugin's wake was the host's only request, in a row, after which its
 * wakes stop. */
export const backgroundKillLimit = 3;
export const killedMessage =
  "Background work stopped: the plugin host stopped answering " +
  `${backgroundKillLimit} times in a row while this plugin's background work was the only ` +
  "request the Home had sent it, so its code likely blocks without yielding. Fix it and publish " +
  "it, or activate its current version to start its background work again.";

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
  readonly sentAt: number;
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
  /** Each plugin's last wake that ended, until the host's next state: a killed host can close the
   * connection before its exit is seen. */
  readonly #ended = new Map<string, { build: string; sentAt: number; endedAt: number }>();
  /** Plugins whose wake was running when the host stalled beside other requests. Their next wake
   * runs alone, so that a stall during it points at them; one that completes clears them. */
  readonly #suspects = new Set<string>();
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
      alone: (plugin) => this.#suspects.has(plugin),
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
   * false when it may not run now. The clock sends one wake per plugin at a time; a direct caller
   * whose plugin is already waking joins that wake, because the host refuses a second one.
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
    const waking: Waking = {
      build: app.host.build,
      sentAt: Date.now(),
      ended: ended.promise,
      earliest: null,
    };
    this.#waking.set(plugin, waking);
    try {
      // Stop can arrive while authorization or account selection is waiting.
      if (signal?.aborted || authority.options.computerStopped?.()) return false;
      await client.wake(plugin, app.host.build, issued.invocation.id);
      this.#suspects.delete(plugin);
      return true;
    } finally {
      issued.release();
      this.#waking.delete(plugin);
      this.#ended.set(plugin, { build: waking.build, sentAt: waking.sentAt, endedAt: Date.now() });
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
    this.#suspects.delete(plugin);
    await this.#timer.refresh(plugin);
    return activated;
  }

  /** The person activated the version already active: background work the watchdog stopped
   * starts again, and so does its count. */
  async resume(plugin: string, build: string) {
    const { store, onError } = this.#tools.options;
    this.#kills.delete(plugin);
    this.#suspects.delete(plugin);
    const owner = await store.resumeBackground(plugin, build);
    if (owner) this.#notices.pluginChanged(owner, { pluginIds: [plugin] });
    await this.#timer.refresh(plugin).catch(onError);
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

  /**
   * The watchdog killed a host that stopped answering. Only wakes sent before the stall began and
   * still running then can have caused it. workerd runs every plugin on one thread, so a stall
   * names a plugin only when its wake was the host's only request and the host had not said that
   * ended plugin code runs on (`Stall.requests`): that counts one kill, and enough in a row stop
   * its background work. Otherwise the wakes running then are suspects, and each one's next wake
   * runs alone. Work a plugin leaves in `waitUntil` after answering is not seen by the Home, so
   * the count is evidence, not proof; activating the version starts the work again.
   */
  hostChanged(state: PluginHostState) {
    const ended = new Map(this.#ended);
    this.#ended.clear();
    const stall = state.unresponsive;
    if (!stall) return;
    const running = new Map<string, string>();
    for (const [plugin, { build, sentAt }] of this.#waking)
      if (sentAt < stall.since) running.set(plugin, build);
    for (const [plugin, { build, sentAt, endedAt }] of ended)
      if (sentAt < stall.since && endedAt >= stall.since) running.set(plugin, build);
    const [only] = running;
    if (!only || running.size > 1 || stall.requests !== 1) {
      for (const plugin of running.keys()) this.#suspects.add(plugin);
      return;
    }
    const [plugin, build] = only;
    const kills = (this.#kills.get(plugin) ?? 0) + 1;
    this.#kills.set(plugin, kills);
    if (kills < backgroundKillLimit) {
      this.#suspects.add(plugin);
      return;
    }
    this.#kills.delete(plugin);
    this.#suspects.delete(plugin);
    void this.#tools.options.store
      .stopBackground(plugin, build, killedMessage)
      .then((stopped) => {
        if (stopped) this.#notices.pluginChanged(stopped, { pluginIds: [plugin] });
        return this.#timer.refresh();
      })
      .catch((error: unknown) => this.#tools.options.onError(error));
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
