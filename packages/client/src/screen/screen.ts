import {
  ReferenceIdSchema,
  AgentConnectionIdSchema,
  TabIdSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import {
  WorkspaceNameSchema,
  WorkspaceReferenceIdSchema,
  workspaceItemLimit,
  type WorkspaceRequest,
  type WorkspaceResult,
  type WorkspaceSnapshot,
  type WorkspaceTarget,
} from "@opensteer/protocol";
import type { VoiceView } from "@opensteer/protocol/voice";
import type { HostClient } from "../host/client.js";
import type { ReferenceDestination } from "../references/contracts.js";
import { refTarget } from "../references/destination.js";

/** The platform's projection of what is on this window, never page or draft text. */
export interface ScreenView {
  readonly threadId: string | null;
  readonly tabId: string | null;
  readonly screen?: string;
  readonly focusedId?: string;
  readonly visibleIds?: readonly string[];
  readonly actions?: readonly string[];
  readonly actionLabels?: Readonly<Record<string, string>>;
  /** Used only to invalidate the local revision when a client target changes. */
  readonly viewKey?: string;
  readonly overlay?: string;
  readonly draft?: boolean;
  /** False when the app cannot answer: signed out, another Home's, or suspended. */
  readonly foreground?: boolean;
  /** The window is there and answers, but the person cannot see it now. */
  readonly hidden?: boolean;
  /**
   * Of the tab and the task it names, the one the person cannot see: the other covers it, or it
   * is not drawn yet. Absent, the two stand side by side, wherever the keyboard is.
   */
  readonly covered?: "tab" | "task" | undefined;
}

export type ScreenNavigation =
  | { kind: "action"; action: string }
  | { kind: "agent"; connectionId: string }
  | { kind: "reference"; destination: ReferenceDestination };

export interface ScreenPort {
  readonly currentView?: () => ScreenView;
  /** Only app navigation, never the person's click, approval or submit handler. */
  readonly navigate?: (target: ScreenNavigation) => boolean;
}

type Position = NonNullable<WorkspaceSnapshot["atSpeech"]>;

function position(view: ScreenView, client: HostClient) {
  // Voice's own conversation is hidden: it is where a call's agent speaks from, never a task.
  const { voiceThreadId } = client.getSnapshot();
  const visibleIds = view.visibleIds?.slice(0, workspaceItemLimit).flatMap((id) => {
    if (id === voiceThreadId) return [];
    const parsed = WorkspaceReferenceIdSchema.safeParse(id);
    return parsed.success
      ? [parsed.data]
      : id.length <= 128 && client.getSnapshot().tabs.get(id)
        ? [id]
        : [];
  });
  return {
    screen: view.screen ? WorkspaceNameSchema.safeParse(view.screen).data : undefined,
    overlay: view.overlay ? WorkspaceNameSchema.safeParse(view.overlay).data : undefined,
    taskId:
      !view.threadId || view.threadId === voiceThreadId
        ? null
        : (ThreadIdSchema.safeParse(view.threadId).data ?? null),
    tabId: view.tabId ? (TabIdSchema.safeParse(view.tabId).data ?? null) : null,
    focusedId:
      !view.focusedId || view.focusedId === voiceThreadId
        ? undefined
        : WorkspaceReferenceIdSchema.safeParse(view.focusedId).data,
    visibleIds,
    draft: view.draft,
  };
}

function visible(
  view: WorkspaceSnapshot,
  target: WorkspaceTarget,
  covered: ScreenView["covered"],
): boolean {
  if ("action" in target) return false;
  if ("tabId" in target) return view.tabId === target.tabId && !view.overlay && covered !== "tab";
  if ("taskId" in target)
    return view.taskId === target.taskId && !view.overlay && covered !== "task";
  const id = target.referenceId;
  if (
    view.screen === "task" &&
    !view.overlay &&
    (id.startsWith("msg_") || id.startsWith("run_")) &&
    view.visibleIds?.includes(id)
  )
    return true;
  return view.focusedId === id;
}

/** Settles with the work, or with nothing as soon as it is called off. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** How often a navigation is checked for, and how long, once the app has accepted it. */
const arrivalCheckMs = 50;
const arrivalWaitMs = 1_200;

/**
 * This app's window as agents see it: what is on it now, and what they put there. One per window,
 * for as long as it is attached to its Home, in a voice call or not. No Home state is inferred
 * from navigation. The platform owns what each request does; every one of them is answered.
 */
export class AppScreen {
  readonly #port: ScreenPort;
  readonly #client: HostClient;
  readonly #name = Date.now().toString(36);
  readonly #changed = new Set<() => void>();
  readonly #shown = new Set<() => void>();
  readonly #unbind: (() => void) | undefined;
  #viewKey = "";
  #waitingKey = "";
  #revision = 0;
  #speech: Position | undefined;
  #arrived: (() => void) | undefined;
  #navigation: AbortSignal | undefined;

  constructor(port: ScreenPort, client: HostClient) {
    this.#port = port;
    this.#client = client;
    this.#unbind = client.bindScreen?.((request, signal) => this.handle(request, signal));
  }

  dispose() {
    this.#unbind?.();
    this.#changed.clear();
    this.#shown.clear();
  }

  /** What is on screen may have changed. Platforms say so; whoever follows the screen hears it. */
  refresh() {
    this.#arrived?.();
    for (const listener of this.#changed) listener();
  }

  subscribe(listener: () => void) {
    this.#changed.add(listener);
    return () => void this.#changed.delete(listener);
  }

  /** Fires each time an agent changed what is on screen. */
  subscribeShown(listener: () => void) {
    this.#shown.add(listener);
    return () => void this.#shown.delete(listener);
  }

  #view(): ScreenView | undefined {
    const snapshot = this.#client.getSnapshot();
    if (!snapshot.user || !snapshot.deploymentId || snapshot.session !== "authenticated") return;
    try {
      const view = this.#port.currentView?.();
      return view?.foreground === false ? undefined : view;
    } catch {
      // A page can unmount during a read.
      return;
    }
  }

  #read(): WorkspaceSnapshot | undefined {
    const input = this.#view();
    if (!input) {
      this.#viewKey = "";
      return;
    }
    const snapshot = this.#client.getSnapshot();
    const current = position(input, this.#client);
    const actions = this.#port.navigate
      ? [...new Set(input.actions?.filter((a) => WorkspaceNameSchema.safeParse(a).success))].slice(
          0,
          workspaceItemLimit,
        )
      : [];
    const labels = actions.flatMap((action) => {
      const label = input.actionLabels?.[action];
      return typeof label === "string" && label.trim()
        ? [[action, label.trim().slice(0, 64)] as const]
        : [];
    });
    const waitingRequestIds = snapshot.waitingRequests
      .slice(0, workspaceItemLimit)
      .flatMap(({ request }) => (request.status === "pending" ? [request.id] : []));
    const { user, deploymentId } = snapshot;
    const key = JSON.stringify([user?.id, deploymentId, current, actions, labels, input.viewKey]);
    const waitingKey = waitingRequestIds.join(",");
    if (this.#viewKey !== key || this.#waitingKey !== waitingKey) {
      this.#viewKey = key;
      this.#waitingKey = waitingKey;
      this.#revision++;
    }
    const revision = `${this.#name}/${this.#revision}`;
    return {
      ...current,
      revision,
      actions,
      ...(labels.length ? { actionLabels: Object.fromEntries(labels) } : {}),
      ...(waitingRequestIds.length ? { waitingRequestIds } : {}),
      ...(this.#speech && this.#speech.revision !== revision ? { atSpeech: this.#speech } : {}),
    };
  }

  #has(target: WorkspaceTarget, view: WorkspaceSnapshot): boolean {
    return visible(view, target, this.#view()?.covered);
  }

  /** Never include user-authored labels or the contents of an ordered list in a context note. */
  orientation(): VoiceView {
    const view = this.#view()?.hidden ? undefined : this.#read();
    if (!view) return { threadId: null, tabId: null };
    return {
      threadId: view.taskId,
      tabId: view.tabId,
      ...(view.screen ? { screen: view.screen } : {}),
      ...(view.overlay ? { overlay: view.overlay } : {}),
      ...(view.focusedId ? { focusedId: view.focusedId } : {}),
      ...(view.waitingRequestIds?.length
        ? { waitingRequestIds: view.waitingRequestIds.slice(0, 8) }
        : {}),
    };
  }

  /** Keeps what was on screen as the person began to speak, for what they say about it. */
  speechBegan() {
    const view = this.#read();
    if (!view) {
      this.#speech = undefined;
      return;
    }
    const {
      actions: _actions,
      actionLabels: _labels,
      waitingRequestIds: _waiting,
      atSpeech: _atSpeech,
      ...snapshot
    } = view;
    this.#speech = snapshot;
  }

  callEnded() {
    this.#speech = undefined;
  }

  async #resolve(
    target: WorkspaceTarget,
    signal: AbortSignal,
  ): Promise<ScreenNavigation | undefined> {
    if ("action" in target) return { kind: "action", action: target.action };
    if ("tabId" in target) {
      const tab = this.#client.getSnapshot().tabs.get(target.tabId);
      return tab && tab.state !== "unavailable"
        ? { kind: "reference", destination: { kind: "tab", tabId: tab.tabId } }
        : undefined;
    }
    if ("taskId" in target)
      return { kind: "reference", destination: { kind: "task", threadId: target.taskId } };
    const agent = AgentConnectionIdSchema.safeParse(target.referenceId);
    if (agent.success) {
      const result = await this.#client.rpc["connections.list"]({}, { signal });
      if (
        !result.ok ||
        ![...result.data.connections, ...result.data.endedConnections].some(
          (connection) => connection.id === agent.data,
        )
      )
        return;
      return { kind: "agent", connectionId: agent.data };
    }
    const ref = await this.#client.references.resolve(ReferenceIdSchema.parse(target.referenceId), {
      refresh: true,
    });
    if (ref.status === "available" && ref.id === target.referenceId)
      return { kind: "reference", destination: refTarget(ref) };
    return;
  }

  async handle(
    { target }: Pick<WorkspaceRequest, "target">,
    signal: AbortSignal,
  ): Promise<WorkspaceResult> {
    if (signal.aborted) return { status: "unavailable" };
    const view = this.#read();
    if (!view) return { status: "unavailable" };
    if (!target) return { status: "observed", view };
    if (this.#navigation && !this.#navigation.aborted) return { status: "busy", view };
    if ("action" in target) {
      if (target.revision !== view.revision) return { status: "stale", view };
      if (!view.actions.includes(target.action)) return { status: "unavailable", view };
    } else if (this.#has(target, view)) return { status: "already-visible", view };

    this.#navigation = signal;
    try {
      const navigation = await untilAborted(this.#resolve(target, signal), signal);
      if (signal.aborted || !navigation) return { status: "unavailable" };
      const before = this.#read();
      if (!before || before.revision !== view.revision) return { status: "stale", view: before };
      const beforeKey = this.#viewKey;
      try {
        if (!this.#port.navigate?.(navigation)) return { status: "unavailable", view: before };
      } catch {
        // A custom navigation callback may already have opened its destination.
        return { status: "sent-unconfirmed" };
      }
      if (signal.aborted) return { status: "sent-unconfirmed" };
      // A successful dispatch only says the app accepted it. Observe the destination.
      return await new Promise<WorkspaceResult>((resolve) => {
        const finish = (result: WorkspaceResult) => {
          clearInterval(check);
          clearTimeout(timer);
          signal.removeEventListener("abort", unknown);
          this.#arrived = undefined;
          resolve(result);
        };
        const unknown = () =>
          finish({ status: "sent-unconfirmed", view: signal.aborted ? undefined : this.#read() });
        const look = () => {
          const after = this.#read();
          if (!after || this.#viewKey === beforeKey) return;
          if (!("action" in target) && !this.#has(target, after)) return;
          finish({ status: "changed", view: after });
          for (const listener of this.#shown) listener();
        };
        const timer = setTimeout(unknown, arrivalWaitMs);
        // The platform says when it moved; what a row or a dialog draws after that is looked for.
        const check = setInterval(look, arrivalCheckMs);
        signal.addEventListener("abort", unknown, { once: true });
        this.#arrived = look;
        look();
      });
    } finally {
      if (this.#navigation === signal) this.#navigation = undefined;
    }
  }
}
