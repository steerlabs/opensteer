import { PluginStore } from "@opensteer/database";
import type { WakeAnswer, WakeRequest } from "@opensteer/plugin-host/protocol";
import { pluginOwnerId } from "../engine-protocol.js";
import type { HostCapabilityHandlers, IssuedInvocation } from "./host-capabilities.js";
import type { PluginHostProcess, PluginHostState } from "./host-process.js";
import { isWake, recordHostReport, type BackgroundNotices } from "./host-reports.js";
import { type HostPlugin, type HostTools } from "./host-tools.js";
import { HostWakeTimer } from "./host-wake-timer.js";

const personal = { caller: pluginOwnerId, mode: "automatic" } as const;

/** A runner acts as the plugin, with only the active build's current account links. */
export async function issueBackground(tools: HostTools, app: HostPlugin) {
  const grant = await tools.grant(app, async () => {
    await tools.options.authority.assert(personal, "background", app.id);
    await tools.check(app);
  });
  await grant.authorize();
  return tools.options.grants.issue({ ...grant, caller: null, purpose: "call" });
}

export class HostBackground {
  readonly #tools: HostTools;
  readonly #process: Pick<PluginHostProcess, "state" | "waitForCleanup">;
  readonly #notices: BackgroundNotices;
  readonly #timer: HostWakeTimer;
  readonly #active = new Map<string, IssuedInvocation>();
  #closed = false;
  constructor(options: {
    tools: HostTools;
    process: Pick<PluginHostProcess, "state" | "waitForCleanup">;
    notices: BackgroundNotices;
  }) {
    const { tools, process, notices } = options;
    this.#tools = tools;
    this.#process = process;
    this.#notices = notices;
    const { client, store, onError } = tools.options;
    this.#timer = new HostWakeTimer({
      store,
      onError,
      idle: () => process.state().status === "idle",
      warm: (signal) => client.health(signal),
      wake: async ({ pluginId, ownerId }, signal) => {
        const active = await new PluginStore(store.database).activeHost(ownerId, pluginId);
        if (!active || !(await this.#allowed(pluginId, signal))) return false;
        signal.throwIfAborted();
        await client.wake(pluginId, undefined, signal);
        return true;
      },
    });
  }

  readonly nextWakeAt = () => this.#timer.nextWakeAt;
  readonly busy = () => this.#active.size > 0;

  async start() {
    if (!this.#closed && !this.#tools.options.authority.options.computerStopped?.())
      await this.#timer.start();
  }

  /** Called after activation commits, including a rollback. The worker may
   * have been prepared while its build was still inadmissible. */
  async activated(plugin: string, build: string, activate: () => Promise<unknown>) {
    const { store } = this.#tools.options;
    await store.acceptReport(
      plugin,
      build,
      { nextWakeAt: new Date(), failure: null, parked: [] },
      [],
    );
    this.#timer.reset(plugin);
    try {
      await activate();
    } finally {
      await this.#timer.refresh();
    }
  }

  async changed(plugin: string) {
    await this.#timer.refresh(plugin);
    const grant = this.#active.get(plugin);
    if (!grant) return;
    const { authority, store } = this.#tools.options;
    const current = await new PluginStore(store.database).activeHost(
      await authority.options.owner(),
      plugin,
    );
    if (current?.host.build !== grant.invocation.build || !(await this.#allowed(plugin)))
      await this.#stop(plugin);
  }

  async #allowed(plugin: string, signal?: AbortSignal) {
    const { authority } = this.#tools.options;
    return (await authority.authorize({ ...personal, operation: "background", plugin }, signal))
      .allowed;
  }

  report: HostCapabilityHandlers["/report"] = async ({ input }) => {
    const { plugin, report, source } = input;
    if (await recordHostReport(this.#tools.options.store, this.#notices, input)) {
      const failed =
        !!report.status.failure ||
        !!report.batch?.runs?.some((run) => run.status === "retrying" || run.status === "failed");
      await this.#timer.reported(plugin, report.nextWakeAt, isWake(source), failed);
    }
    return { ok: true };
  };

  wake = async (request: WakeRequest): Promise<WakeAnswer> => {
    const { plugin, build, invocation } = request;
    const refused = { invocation: null };
    if (request.phase === "end") {
      if (this.#active.get(plugin)?.invocation.id === invocation) await this.#release(plugin);
      return refused;
    }
    const tools = this.#tools;
    const { authority } = tools.options;
    const process = this.#process.state();
    if (
      process.status !== "ready" ||
      !this.#timer.available(plugin) ||
      !(await this.#allowed(plugin))
    )
      return refused;
    const owner = await authority.options.owner();
    const app = (await tools.plugins(owner)).find((a) => a.id === plugin && a.host.build === build);
    if (!app) return refused;
    const issued = await issueBackground(tools, app);
    // Stop can arrive while authorization or account selection is waiting.
    const current = this.#process.state();
    if (
      current.status !== "ready" ||
      current.generation !== process.generation ||
      !this.#timer.available(plugin) ||
      authority.options.computerStopped?.()
    ) {
      issued.release();
      return refused;
    }
    this.#active.set(plugin, issued);
    this.#timer.began(plugin);
    return { invocation: issued.invocation.id };
  };

  async #release(plugin: string) {
    this.#active.get(plugin)?.release();
    this.#active.delete(plugin);
    await this.#timer.ended(plugin);
  }

  /** A crashed process cannot return its final grants. The supervisor waits
   * for process-tree cleanup before it can serve the next generation. */
  hostChanged(state: PluginHostState) {
    if (state.status === "starting" || state.status === "ready") return;
    for (const plugin of this.#active.keys()) void this.#release(plugin);
    void this.#timer.refresh();
  }

  async #stop(plugin: string, signal?: AbortSignal) {
    const grant = this.#active.get(plugin);
    if (!grant) return;
    if (this.#process.state().status === "ready")
      await this.#tools.options.client.stopWake(plugin, signal);
    await this.#process.waitForCleanup();
    if (grant === this.#active.get(plugin)) await this.#release(plugin);
  }

  /** Stop closes admission before waiting. Sleeping work stays stored in the
   * plugin. With no admitted runner we need only proof of process cleanup. */
  async agentWork(stopped: boolean, signal?: AbortSignal) {
    if (!stopped) {
      await this.start();
      return !this.#closed;
    }
    this.#timer.stop();
    await Promise.all([...this.#active.keys()].map((plugin) => this.#stop(plugin, signal)));
    await this.#process.waitForCleanup();
    return !this.busy();
  }

  close() {
    this.#closed = true;
    this.#timer.stop();
    for (const plugin of this.#active.keys()) void this.#release(plugin);
  }
}
