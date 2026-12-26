import { randomUUID } from "node:crypto";
import {
  AppIdSchema,
  hiddenTarget,
  type AppId,
  type AuthenticatedSession,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { PluginTunnelError, type PluginTunnel } from "./plugin-tunnel.js";
import type { PluginPage } from "./plugin-catalogue.js";

const unavailable = () => hiddenTarget("That item is unavailable.", "not_found");
type Preview = {
  readonly id: AppId;
  readonly owner: UserId;
  readonly session: AuthenticatedSession["id"];
  readonly task: ThreadId;
  readonly runner: RunnerId;
  readonly port: number;
  readonly lifetime: AbortController;
};

/** An open view, never an installation. Only the signed-in person can mint or close one.
 * The task chooses the computer, and a later move never retargets an open page. */
export class TaskPreviews {
  readonly #views = new Map<string, Preview>();
  readonly #computer: (owner: UserId, task: ThreadId) => Promise<RunnerId | null>;
  readonly #tunnels: Pick<PluginTunnel, "connect" | "close">;
  constructor(
    computer: (owner: UserId, task: ThreadId) => Promise<RunnerId | null>,
    tunnels: Pick<PluginTunnel, "connect" | "close">,
  ) {
    this.#computer = computer;
    this.#tunnels = tunnels;
  }
  ids() {
    return this.#views.keys();
  }
  has(id: string) {
    return this.#views.has(id);
  }
  async open(session: AuthenticatedSession, task: ThreadId, port: number) {
    const owner = session.user.id;
    const runner = await this.#computer(owner, task);
    if (!runner) throw unavailable();
    const id = AppIdSchema.parse(`app_${randomUUID()}`);
    // Bound abandoned views when a client goes away without closing its frame.
    if (this.#views.size >= 256) this.#end(this.#views.values().next().value!);
    this.#views.set(id, {
      id,
      owner,
      session: session.id,
      task,
      runner,
      port,
      lifetime: new AbortController(),
    });
    return id;
  }
  /** Keep the waiting state in the signed-in app. Send no HTTP request and retain
   * no socket or authority from this check. The document proves its own peer. */
  async openWhenReady(
    session: AuthenticatedSession,
    task: ThreadId,
    port: number,
    signal: AbortSignal,
  ) {
    const id = await this.open(session, task, port);
    try {
      const { stream } = await this.connect(session.user.id, id, signal);
      stream.destroy();
      signal.throwIfAborted();
      return id;
    } catch (error) {
      this.close(session, id);
      if (error instanceof PluginTunnelError && error.reason === "preview_offline") return null;
      throw error;
    }
  }
  close(session: AuthenticatedSession, id: string) {
    const view = this.#views.get(id);
    if (view?.session === session.id && view.owner === session.user.id) this.#end(view);
  }
  #end(view: Preview) {
    this.#views.delete(view.id);
    view.lifetime.abort();
    this.#tunnels.close(view.id);
  }
  async page(owner: UserId, id: string): Promise<PluginPage | null> {
    const view = this.#views.get(id);
    if (!view || view.owner !== owner) return null;
    if ((await this.#computer(owner, view.task)) !== view.runner) {
      this.#end(view);
      return null;
    }
    if (view.lifetime.signal.aborted) return null;
    return {
      name: `localhost:${view.port}`,
      source: "server",
      state: "running",
      version: 1,
      generation: 1,
      previewSession: view.session,
    };
  }
  // Called only after the gateway checked the session and read this view for this request.
  connect(owner: UserId, id: string, signal: AbortSignal) {
    const view = this.#views.get(id);
    if (!view || view.owner !== owner) throw unavailable();
    return this.#tunnels.connect(
      {
        preview: true,
        threadId: view.task,
        appId: view.id,
        port: view.port,
        targetRunnerId: view.runner,
      },
      AbortSignal.any([signal, view.lifetime.signal]),
    );
  }
}
