import { PluginStore } from "@opensteer/database";
import type { WakeAnswer, WakeRequest } from "@opensteer/plugin-host/protocol";
import { pluginOwnerId } from "../engine-protocol.js";
import type { HostCapabilityHandlers, IssuedInvocation } from "./host-capabilities.js";
import type { PluginHostProcess, PluginHostState } from "./host-process.js";
import { recordHostReport, type BackgroundNotices } from "./host-reports.js";
import { changed, type HostPlugin, type HostTools } from "./host-tools.js";
import { HostWakeTimer } from "./host-wake-timer.js";

const personal = { caller: pluginOwnerId, mode: "automatic" } as const;

/** A runner acts as the plugin, with only the active build's current account links. */
export async function issueBackground(
  tools: HostTools,
  app: HostPlugin,
  authorize: () => Promise<void>,
) {
  const { service, invocations } = tools.options;
  const detail = app.slots.length
    ? (await service.installed({ plugins: [app.id] }, personal)).find((d) => d.plugin.id === app.id)
    : undefined;
  if (app.slots.length && !detail) throw changed();
  await authorize();
  return invocations.issue(
    {
      plugin: app.id,
      build: app.host.build,
      ownerId: app.ownerId,
      slots: app.slots,
      links: detail?.links ?? [],
      authorize,
    },
    true,
  );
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
    const { client, store, authority, onError } = tools.options;
    this.#timer = new HostWakeTimer({
      store,
      onError,
      idle: () => process.state().status === "idle",
      warm: (signal) => client.health(signal),
      wake: async ({ pluginId, ownerId }, signal) => {
        const active = await new PluginStore(store.database).activeHost(ownerId, pluginId);
        if (
          !active ||
          !(
            await authority.authorize(
              { ...personal, plugin: pluginId, operation: "background" },
              signal,
            )
          ).allowed
        )
          return false;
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
  async activated(plugin: string, build: string) {
    const { store } = this.#tools.options;
    await store.acceptReport(
      plugin,
      build,
      { nextWakeAt: new Date(), failure: null, parked: [] },
      [],
    );
    await this.changed(plugin);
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

  async #allowed(plugin: string) {
    const { authority } = this.#tools.options;
    return (await authority.authorize({ ...personal, operation: "background", plugin })).allowed;
  }

  readonly report: HostCapabilityHandlers["/report"] = async ({ input }) => {
    const { plugin, report, source } = input;
    if (await recordHostReport(this.#tools.options.store, this.#notices, input)) {
      const failed =
        !!report.status.failure ||
        !!report.batch?.runs?.some((run) => run.status === "retrying" || run.status === "failed");
      await this.#timer.reported(
        plugin,
        report.nextWakeAt,
        ["wake", "alarm", "queued"].includes(source),
        failed,
      );
    }
    return { ok: true };
  };

  readonly wake = async (request: WakeRequest): Promise<WakeAnswer> => {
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
    const authorize = async () => {
      await authority.assert(personal, "background", plugin);
      await tools.check(app);
    };
    const issued = await issueBackground(tools, app, authorize);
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
