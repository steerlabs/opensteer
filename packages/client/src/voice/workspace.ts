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
import type { VoiceCallIdentity } from "./contract.js";

/** The platform's projection of the foreground workspace, never page or draft text. */
export interface WorkspaceView {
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
  readonly foreground?: boolean;
}

export type WorkspaceNavigation =
  | { kind: "action"; action: string }
  | { kind: "agent"; connectionId: string }
  | { kind: "reference"; destination: ReferenceDestination };

export interface WorkspacePort {
  readonly currentView?: () => WorkspaceView;
  /** Only app navigation, never the person's click, approval or submit handler. */
  readonly navigate?: (target: WorkspaceNavigation) => boolean;
}

type Position = NonNullable<WorkspaceSnapshot["atSpeech"]>;

function position(view: WorkspaceView, client: HostClient, identity: VoiceCallIdentity) {
  const visibleIds = view.visibleIds?.slice(0, workspaceItemLimit).flatMap((id) => {
    if (id === identity.threadId) return [];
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
      !view.threadId || view.threadId === identity.threadId
        ? null
        : (ThreadIdSchema.safeParse(view.threadId).data ?? null),
    tabId: view.tabId ? (TabIdSchema.safeParse(view.tabId).data ?? null) : null,
    focusedId:
      !view.focusedId || view.focusedId === identity.threadId
        ? undefined
        : WorkspaceReferenceIdSchema.safeParse(view.focusedId).data,
    visibleIds,
    draft: view.draft,
  };
}

function visible(view: WorkspaceSnapshot, target: WorkspaceTarget): boolean {
  if ("action" in target) return false;
  if ("tabId" in target) return view.tabId === target.tabId && !view.overlay;
  const id = "taskId" in target ? target.taskId : target.referenceId;
  if (
    view.screen === "task" &&
    !view.overlay &&
    (id.startsWith("msg_") || id.startsWith("run_")) &&
    view.visibleIds?.includes(id)
  )
    return true;
  return (
    view.focusedId === id || (!view.overlay && !view.tabId && view.taskId === id && !view.focusedId)
  );
}

/** One call, one foreground window. No host state is inferred from navigation. */
export class WorkspaceControl {
  readonly #port: WorkspacePort;
  readonly #client: HostClient;
  readonly #identity: VoiceCallIdentity;
  readonly #owner: string | undefined;
  readonly #deployment: string | null;
  #viewKey = "";
  #waitingKey = "";
  #revision = 0;
  #speech: Position | undefined;
  #pending: ((view: WorkspaceSnapshot | undefined) => void) | undefined;
  #navigation: AbortSignal | undefined;

  constructor(port: WorkspacePort, client: HostClient, identity: VoiceCallIdentity) {
    this.#port = port;
    this.#client = client;
    this.#identity = identity;
    const snapshot = client.getSnapshot();
    this.#owner = snapshot.user?.id;
    this.#deployment = snapshot.deploymentId;
  }

  #read(): WorkspaceSnapshot | undefined {
    const snapshot = this.#client.getSnapshot();
    if (
      !this.#owner ||
      !this.#deployment ||
      snapshot.deploymentId !== this.#deployment ||
      snapshot.user?.id !== this.#owner ||
      snapshot.session !== "authenticated"
    )
      return;
    let input;
    try {
      input = this.#port.currentView?.();
    } catch {
      // A page can unmount during a read. Keep the audio call independent of it.
    }
    if (!input || input.foreground === false) {
      this.#viewKey = "";
      return;
    }
    const current = position(input, this.#client, this.#identity);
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
    const key = JSON.stringify([current, actions, labels, input.viewKey]);
    const waitingKey = waitingRequestIds.join(",");
    if (this.#viewKey !== key || this.#waitingKey !== waitingKey) {
      this.#viewKey = key;
      this.#waitingKey = waitingKey;
      this.#revision++;
    }
    const revision = this.#identity.runId + "/" + this.#revision;
    return {
      ...current,
      revision,
      actions,
      ...(labels.length ? { actionLabels: Object.fromEntries(labels) } : {}),
      ...(waitingRequestIds.length ? { waitingRequestIds } : {}),
      ...(this.#speech && this.#speech.revision !== revision ? { atSpeech: this.#speech } : {}),
    };
  }

  /** Never include user-authored labels or the contents of an ordered list in a context note. */
  orientation(): VoiceView {
    const view = this.#read();
    this.#pending?.(view);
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

  /** Observe pending navigation immediately. Ordinary UI changes coalesce in the controller. */
  refresh() {
    if (!this.#navigation) return;
    const view = this.#read();
    this.#pending?.(view);
  }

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

  async #resolve(
    target: WorkspaceTarget,
    signal: AbortSignal,
  ): Promise<WorkspaceNavigation | undefined> {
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
        ![...result.data.connections, ...(result.data.endedConnections ?? [])].some(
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

  async handle(request: WorkspaceRequest, signal: AbortSignal): Promise<WorkspaceResult> {
    if (
      signal.aborted ||
      request.runId !== this.#identity.runId ||
      request.threadId !== this.#identity.threadId
    )
      return { status: "unavailable" };
    const view = this.#read();
    if (!view) return { status: "unavailable" };
    const { target } = request;
    if (!target) return { status: "observed", view };
    if (this.#navigation && !this.#navigation.aborted) return { status: "busy", view };
    if ("action" in target) {
      if (target.revision !== view.revision) return { status: "stale", view };
      if (!view.actions.includes(target.action)) return { status: "unavailable", view };
    } else if (visible(view, target)) return { status: "already-visible", view };

    this.#navigation = signal;
    try {
      const navigation = await this.#resolve(target, signal);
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
          clearTimeout(timer);
          signal.removeEventListener("abort", unknown);
          this.#pending = undefined;
          resolve(result);
        };
        const unknown = () =>
          finish({ status: "sent-unconfirmed", view: signal.aborted ? undefined : this.#read() });
        const timer = setTimeout(unknown, 1200);
        signal.addEventListener("abort", unknown, { once: true });
        this.#pending = (after) => {
          if (
            after &&
            this.#viewKey !== beforeKey &&
            ("action" in target || visible(after, target))
          )
            finish({ status: "changed", view: after });
        };
        this.refresh();
      });
    } finally {
      if (this.#navigation === signal) this.#navigation = undefined;
    }
  }
}
