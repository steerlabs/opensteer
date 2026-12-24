import type {
  BrowserHistoryItem,
  BrowserTabHistory,
  ClosedPosition,
  Tab,
  TabId,
} from "@opensteer/core";
import type {
  HostedBrowserCapabilities,
  HostedBrowserCommand,
  HostedBrowserEvent,
  HostedBrowserTab,
} from "@opensteer/protocol/hosted-browser";
import type { BrowserCommand, HostedBrowserPlacement, HostClient } from "./client.js";
import { hostSnapshotStore, rawSnapshot } from "./host-snapshot-store.js";
import { HostedBrowserCatalog } from "./hosted-browser-catalog.js";
import {
  HostedBrowserFrame,
  type HostedPhase,
  type HostedFrameHost,
} from "./hosted-browser-frame.js";
import { hostedIdentity, hostedTabId, type HostedBrowserHome } from "./hosted-browser-home.js";

type Message<T extends HostedBrowserEvent["t"]> = Extract<HostedBrowserEvent, { t: T }>;
type Request = Extract<HostedBrowserCommand, { requestId: string }>;
type Restore = { readonly tabId: TabId; readonly reopenAt?: ClosedPosition };
interface Pending {
  command: Request;
  from?: Restore | undefined;
  sent: boolean;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (value: string) => void;
  reject: (err: Error) => void;
}
export interface HostedBrowserState {
  phase: HostedPhase;
  painted?: boolean;
  focused?: boolean;
  caps: HostedBrowserCapabilities;
  tabs: readonly HostedBrowserTab[];
  active: string | null;
  switching?: string | undefined;
  error?: string | undefined;
  history?: (BrowserTabHistory & { tabId: string }) | undefined;
  find?: Message<"find-result"> | undefined;
  attention?: Message<"attention"> | undefined;
  download?: Message<"download"> | undefined;
  fullscreen?: boolean;
}
const empty = (): HostedBrowserState => ({ phase: "idle", caps: {}, tabs: [], active: null });
const unavailable = () => new Error("The browser is unavailable. Try again.");
const nothing = () => undefined;
function waitForReply(job: Pending) {
  job.timer = setTimeout(() => job.reject(unavailable()), 90_000);
}

export const hostedCapabilities = {
  guest: false,
  extensions: false,
  extraProfiles: false,
} as const;

// A sheet is rendered inside its opener. Only real tabs can be selected,
// followed by the shell, or recorded in Home's catalog.
function stripTabs(event: Message<"tabs">, previous: string | null): Message<"tabs"> {
  if (!event.tabs.some((tab) => tab.popup)) return event;
  const tabs = event.tabs.filter((tab) => !tab.popup);
  const sheet = event.tabs.find((tab) => tab.id === event.active && tab.popup);
  const active = sheet
    ? ([sheet.openerId, previous].find((id) => tabs.some((tab) => tab.id === id)) ?? null)
    : event.active;
  return { ...event, tabs, active };
}

/** One person controller per placement. A watch is deliberately a separate session. */
export class HostedBrowser {
  readonly placement: HostedBrowserPlacement;
  readonly frame: HostedBrowserFrame;
  readonly #client: HostClient;
  readonly #home: HostedBrowserHome;
  readonly #catalog: HostedBrowserCatalog | undefined;
  readonly #launch: (browser: HostedBrowser) => () => void;
  readonly #listeners = new Set<() => void>();
  readonly #events = new Set<(e: HostedBrowserEvent) => void>();
  readonly #pending = new Map<string, Pending>();
  /** Gives up each reload that waits for its browser to open. */
  readonly #reloads = new Set<() => void>();
  #state = empty();
  #listed = false;
  readonly #moved = new Set<string>();
  readonly #watches = new Set<HostedBrowser>();
  #parent: HostedBrowser | undefined;
  #detached = false;
  #requested: string | undefined;
  #owner: string | null = null;
  #next = 0;
  #latestHistory: string | undefined;
  constructor(
    client: HostClient,
    placement: HostedBrowserPlacement,
    home: HostedBrowserHome,
    launch: (browser: HostedBrowser) => () => void = () => nothing,
    watch?: TabId,
  ) {
    this.#client = client;
    this.#home = home;
    this.#launch = launch;
    this.placement = placement;
    const browserId = placement.browserId;
    if (!watch)
      this.#catalog = new HostedBrowserCatalog(client, placement, home, () => this.patch({}));
    this.frame = new HostedBrowserFrame(
      watch ? { browserId, watch: true, tabId: watch } : { browserId, watch: false },
      home,
      (phase) => {
        if (phase === "closed" || phase === "signedOut" || (watch && phase === "ended")) {
          this.#catalog?.dispose();
          for (const watcher of this.#watches) watcher.frame.signOut(phase === "closed");
          this.#state = empty();
          this.cancel();
        }
        this.patch({ phase });
      },
      (event) => this.receive(event),
      (startFailed) => {
        this.#listed = false;
        for (const task of this.#pending.values()) {
          if (!task.sent) continue;
          // Keep the failure visible even if a create was in flight. Hold its
          // place until Cancel or a fresh connection, without replaying it.
          if (startFailed && task.command.t === "new-tab") clearTimeout(task.timer);
          else task.reject(unavailable());
        }
        this.patch({
          caps: {},
          switching: undefined,
          history: undefined,
          find: undefined,
          fullscreen: false,
          focused: false,
          painted: false,
        });
      },
    );
  }
  watch(tabId: TabId) {
    if (this.frame.watch || !this.guest(tabId)) throw unavailable();
    const watch = new HostedBrowser(this.#client, this.placement, this.#home, undefined, tabId);
    watch.#parent = this;
    return watch;
  }
  getSnapshot = () => this.#state;
  // Keep the previous strip visible during replacement, but never use its
  // selection to release the input cover on the new document.
  inputTab = () => (this.#listed && !this.#state.switching ? this.#state.active : null);
  /** Whether the document shown now has named its tabs. Until then no page is on screen. */
  get listed() {
    return this.#listed;
  }
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  onEvent = (listener: (event: HostedBrowserEvent) => void) => {
    this.#events.add(listener);
    return () => {
      this.#events.delete(listener);
    };
  };
  // The strip owns selection. A newly opened child can take its opener's
  // place. For an existing tab only an explicit word from our selected row
  // can do that, never another device's idea of which tab is active.
  onTabSwitch(selected: string | undefined, show: (id: TabId) => void) {
    let previous = this.#state.tabs;
    return this.onEvent((event) => {
      const before = previous;
      if (event.t === "tabs") previous = event.tabs;
      if (!selected || !this.frame.visible || this.frame.watch) return;
      if (event.t === "front-tab") {
        if (event.from !== selected || event.id === selected || !this.#listed) return;
        const rows = this.#state.tabs;
        if (rows.some((t) => t.id === selected) && rows.some((t) => t.id === event.id))
          show(this.id(event.id));
      } else if (
        event.t === "tabs" &&
        event.active &&
        event.active !== selected &&
        !event.requestId &&
        !before.some((t) => t.id === event.active) &&
        event.tabs.some((t) => t.id === event.active && t.openerId === selected)
      )
        show(this.id(event.active));
    });
  }
  private patch(patch: Partial<HostedBrowserState>) {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }
  mount(host: HostedFrameHost) {
    this.#detached = false;
    this.#parent?.register(this);
    const detach = this.frame.mount(host);
    const check = () => {
      const snapshot = rawSnapshot(this.#client.getSnapshot());
      const owner = snapshot.user?.id;
      if (
        snapshot.session === "authentication-required" ||
        (owner && this.#owner && this.#owner !== owner)
      )
        this.signOut();
      else if (owner) this.#owner = owner;
    };
    const unsubscribe = hostSnapshotStore(this.#client).subscribe(check);
    check();
    return () => {
      unsubscribe();
      this.#parent?.unregister(this);
      detach();
      this.#detached = true;
      queueMicrotask(() => {
        if (this.#detached) this.cancel();
      });
    };
  }
  private register(watch: HostedBrowser) {
    this.#watches.add(watch);
  }
  private unregister(watch: HostedBrowser) {
    this.#watches.delete(watch);
  }
  signOut() {
    this.frame.signOut();
  }
  cancel() {
    for (const pending of this.#pending.values()) pending.reject(unavailable());
    for (const reload of this.#reloads) reload();
  }
  id(id: string) {
    return hostedTabId(this.placement.browserId, id);
  }
  guest(tabId: string | undefined) {
    const bound = hostedIdentity(tabId);
    return bound?.browserId === this.placement.browserId ? bound.id : undefined;
  }
  contextSession(tabId: string) {
    if (!this.guest(tabId)) return undefined;
    const viewer = this.#client.tabViewer(tabId);
    return viewer?.kind === "page" && viewer.surfaceId === tabId ? viewer.sessionId : undefined;
  }
  document(tabId: string) {
    const id = this.guest(tabId);
    const tab = this.#state.tabs.find((t) => t.id === id);
    return this.#listed &&
      this.#state.phase === "live" &&
      this.#state.caps.documentId &&
      tab?.documentId &&
      this.#catalog?.confirmed(tab.id, tab.documentId) &&
      !tab.pendingUrl &&
      !tab.loadError
      ? tab
      : undefined;
  }
  private receive(message: HostedBrowserEvent) {
    const state = this.#state;
    const event = message.t === "tabs" ? stripTabs(message, state.active) : message;
    switch (event.t) {
      case "connected":
        // A new connection cannot answer a previous frame's request.
        for (const task of this.#pending.values()) if (task.sent) task.reject(unavailable());
        this.patch({ caps: event.caps, error: undefined });
        break;
      case "tabs": {
        const ids = new Set(event.tabs.map((tab) => tab.id));
        if (
          ids.size !== event.tabs.length ||
          event.tabs.some((t) => t.id.length > 256 || (t.openerId?.length ?? 0) > 256)
        )
          return;
        if (this.frame.watch && event.tabs.some((tab) => tab.id !== this.#requested)) return;
        const pending = event.requestId ? this.#pending.get(event.requestId) : undefined;
        const operation = pending?.command;
        const closing = new Set<string>();
        for (const { command } of this.#pending.values())
          if (command.t === "close-tab") closing.add(command.tabId);
        const closed = state.tabs
          .filter((row) => this.#listed && !ids.has(row.id) && !closing.has(row.id))
          .map((row) => row.id);
        const confirmed =
          pending?.sent &&
          operation?.t === "close-tab" &&
          event.tabId === operation.tabId &&
          !ids.has(operation.tabId);
        if (confirmed) closed.push(operation.tabId);
        const created =
          pending?.sent && operation?.t === "new-tab" && event.tabId && ids.has(event.tabId)
            ? event.tabId
            : undefined;
        const tabs = event.tabs.map((tab) => {
          const {
            loading,
            audible,
            pendingUrl,
            committedUrl,
            loadError,
            documentId,
            zoom,
            ...base
          } = tab;
          return {
            ...base,
            ...(state.caps.loading ? { loading } : {}),
            ...(state.caps.audible ? { audible } : {}),
            ...(state.caps.pendingUrl ? { pendingUrl } : {}),
            ...(state.caps.committedUrl ? { committedUrl } : {}),
            ...(state.caps.loadError ? { loadError } : {}),
            ...(state.caps.documentId ? { documentId } : {}),
            ...(state.caps.zoom ? { zoom } : {}),
          };
        });
        // A close may publish an uncorrelated list before the page answers its
        // unload prompt. Keep its row until this operation has a definitive answer.
        for (const row of state.tabs) {
          if (closing.has(row.id) && !ids.has(row.id) && !closed.includes(row.id)) tabs.push(row);
        }
        const changing =
          created && pending?.from ? { from: pending.from.tabId, id: created } : undefined;
        this.#catalog?.project(
          tabs,
          closed,
          changing,
          pending?.from?.reopenAt,
          confirmed ? operation.tabId : undefined,
        );
        const first = !this.#listed;
        this.#listed = true;
        this.patch({
          tabs,
          active: event.active,
          switching:
            state.switching && ids.has(state.switching) && state.switching !== event.active
              ? state.switching
              : undefined,
          ...(state.active !== event.active && state.caps.presented && !this.frame.watch
            ? { painted: false }
            : {}),
          ...(state.active !== event.active
            ? { find: undefined, history: undefined, error: undefined }
            : {}),
        });
        if (created) pending?.resolve(created);
        if (confirmed) pending?.resolve(operation.tabId);
        if (
          first &&
          this.#requested &&
          ids.has(this.#requested) &&
          event.active !== this.#requested
        )
          this.select(this.#requested);
        this.flush();
        break;
      }
      case "visit": {
        if (state.caps.visits) {
          const { t: _t, ...visit } = event;
          if (this.#state.tabs.some((tab) => tab.id === visit.tabId)) this.#catalog?.visit(visit);
        }
        break;
      }
      case "tab-icon":
        this.patch({
          tabs: state.tabs.map((tab) => (tab.id === event.id ? { ...tab, icon: event.icon } : tab)),
        });
        break;
      case "history":
      case "zoom": {
        const pending = this.#pending.get(event.requestId);
        if (!pending || pending.command.t !== event.t || pending.command.tabId !== event.tabId)
          return;
        if (
          event.t === "history" &&
          !("error" in event) &&
          (event.requestId !== this.#latestHistory || event.tabId !== state.active)
        ) {
          pending.resolve(event.tabId);
          return;
        }
        if ("error" in event) {
          if (event.t === "history") this.historyRefused(pending, event.error);
          else pending.reject(unavailable());
        } else {
          if (event.t === "history")
            this.patch({
              history: {
                tabId: event.tabId,
                index: event.index,
                entries: event.entries.map((entry, index) => ({ ...entry, index })),
              },
            });
          else
            this.patch({
              tabs: state.tabs.map((tab) =>
                tab.id === event.tabId ? { ...tab, zoom: event.factor } : tab,
              ),
            });
          pending.resolve(event.tabId);
        }
        break;
      }
      case "refused": {
        if (event.what === "history" || event.what === "zoom") {
          const task = this.#pending.get(event.requestId);
          if (task?.command.t !== event.what || (event.tabId && event.tabId !== task.command.tabId))
            return;
          if (event.what === "history") this.historyRefused(task, event.why);
          else {
            const { command } = task;
            task.resolve(command.tabId);
            const asked = command.t === "zoom" && command.factor !== undefined;
            if (asked && state.active === command.tabId) this.patch({ error: event.why });
          }
          break;
        }
        if (event.requestId) {
          const task = this.#pending.get(event.requestId);
          if (
            (event.what === "close-tab" &&
              task?.command.t === "close-tab" &&
              event.tabId === task.command.tabId) ||
            (event.what === "create-tab" && task?.command.t === "new-tab")
          )
            task.reject(new Error(event.why));
        }
        this.patch({ error: event.why });
        break;
      }
      case "presented":
        if (
          !state.caps.presented ||
          this.frame.watch ||
          !this.frame.visible ||
          event.tabId !== state.active
        )
          return;
        this.patch({ painted: true });
        break;
      case "status":
        if (event.state === "live") this.flushOrder();
        // Only Watch and older shells use the link as a proxy for a picture.
        if (event.state === "live" && (this.frame.watch || !state.caps.presented))
          this.patch({ painted: true });
        break;
      case "attention":
        this.patch({ attention: event });
        break;
      case "focus":
        this.patch({ focused: event.in });
        break;
      case "fullscreen":
        this.patch({ fullscreen: event.on });
        break;
      case "download":
        if (state.caps.files) this.patch({ download: event });
        break;
      case "find-result":
        if (state.caps.find && event.tabId === state.active) this.patch({ find: event });
        break;
    }
    for (const listener of this.#events) listener(event);
  }
  get creating() {
    for (const task of this.#pending.values()) if (task.command.t === "new-tab") return true;
    return false;
  }
  reorder(tabIds: readonly TabId[]) {
    for (const tabId of tabIds) {
      const id = this.guest(tabId);
      if (id) this.#moved.add(id);
    }
    this.flushOrder();
  }
  private flushOrder() {
    if (!this.#moved.size || !this.#listed || !this.frame.visible || this.#state.phase !== "live")
      return;
    // Recompute anchors on reveal. A saved pin, local tab or another
    // browser's tab cannot anchor a move in this guest.
    const rows = this.#client.getSnapshot().tabs;
    const live = new Set(this.#state.tabs.map((t) => t.id));
    let before: string | null = null;
    for (const tabId of [...rows.strip.ordered].reverse()) {
      const id = this.guest(tabId);
      if (!id || !live.has(id) || rows.get(tabId)?.state === "asleep") continue;
      if (this.#moved.has(id) && !this.frame.send({ t: "move-tab", tabId: id, before })) return;
      before = id;
    }
    this.#moved.clear();
  }
  private flush() {
    if (!this.#listed || !this.frame.visible) return;
    this.flushOrder();
    for (const job of this.#pending.values()) {
      if (job.sent) continue;
      job.sent = true;
      if (!this.frame.send(job.command)) job.sent = false;
      else if (job.command.t === "close-tab") {
        // Admission is bounded. Once sent the frame owns the Leave / Stay
        // deadline and a disconnect still rejects every in-flight request.
        clearTimeout(job.timer);
      } else if (job.command.t === "new-tab" && this.#pending.has(job.command.requestId)) {
        // The launch owns the visible retry/cancel surface. Only start the
        // reply deadline when a browser actually takes the create command.
        waitForReply(job);
      }
    }
  }
  visibility(visible: boolean, focused: boolean, tabId?: string) {
    const id = this.guest(tabId);
    if (id) this.#requested = id;
    const wasVisible = this.frame.visible;
    this.frame.visibility(visible, focused, id);
    // A retained session already has its list. Wake strip reload subscribers
    // on reveal, since there need not be another list or phase change.
    if (!wasVisible && this.frame.visible && this.#listed) {
      // A first list received under a covered panel could not select then.
      if (!this.frame.watch && id && this.#state.tabs.some((tab) => tab.id === id)) this.select(id);
      this.patch({});
    }
    if (visible) this.flush();
  }
  select(id: string) {
    this.#requested = id;
    if (this.#state.attention?.tabId === id) this.patch({ attention: undefined });
    // Compare against the last selection sent. On a quick A → B → A the
    // reported tab may still be A even though the frame is switching to B.
    if (
      this.#listed &&
      id !== (this.#state.switching ?? this.#state.active) &&
      this.send({ t: "select-tab", tabId: id })
    )
      this.patch({ switching: id });
  }
  send(command: HostedBrowserCommand) {
    const caps = this.#state.caps;
    if (
      (command.t === "edit" && !caps.edit) ||
      (command.t === "print" && !caps.print) ||
      ((command.t === "find" || command.t === "find-stop") && !caps.find) ||
      (command.t === "reload" && command.hard && !caps.hardReload) ||
      (command.t === "stop" && !caps.loading)
    )
      return false;
    // A notice answers one order; the next order starts without it.
    if (this.#state.error) this.patch({ error: undefined });
    return this.frame.send(command);
  }
  private request(command: Request, from?: Restore) {
    if (this.frame.watch || this.#state.phase === "signedOut" || this.#state.phase === "closed")
      return Promise.reject(unavailable());
    const finish = this.#launch(this);
    const answer = new Promise<string>((resolve, reject) => {
      const done = () => {
        clearTimeout(job.timer);
        this.#pending.delete(command.requestId);
      };
      const fail = (error: Error) => {
        done();
        reject(error);
      };
      const job: Pending = {
        command,
        from,
        sent: false,
        reject: fail,
        resolve: (value) => {
          done();
          resolve(value);
        },
      };
      if (command.t !== "new-tab") waitForReply(job);
      this.#pending.set(command.requestId, job);
      this.flush();
    });
    return answer.finally(finish);
  }
  private next() {
    return String(++this.#next);
  }
  async create(url: string, typed?: boolean, from?: Restore): Promise<Tab> {
    const id = await this.request(
      { t: "new-tab", requestId: this.next(), url, ...(typed ? { typed } : {}) },
      from,
    );
    const row = this.#client.getSnapshot().tabs.get(this.id(id));
    if (!row) throw unavailable();
    return row;
  }
  async reload(tabId: string) {
    const id = this.guest(tabId);
    if (!id) throw unavailable();
    if (this.#listed && this.send({ t: "reload", tabId: id })) return;
    const done = this.#launch(this);
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (ok: boolean) => {
          unsubscribe();
          clearTimeout(timer);
          this.#reloads.delete(giveUp);
          if (ok) resolve();
          else reject(unavailable());
        };
        const giveUp = () => finish(false);
        this.#reloads.add(giveUp);
        const timer = setTimeout(giveUp, 60_000);
        const unsubscribe = this.subscribe(() => {
          if (this.#listed && this.frame.visible) finish(this.send({ t: "reload", tabId: id }));
          else if (["signedOut", "closed"].includes(this.#state.phase)) finish(false);
        });
      });
    } finally {
      done();
    }
  }
  async close(tabId: string, waitForHome = false) {
    const id = this.guest(tabId);
    if (!id) throw unavailable();
    await this.request({ t: "close-tab", tabId: id, requestId: this.next() });
    if (waitForHome) await this.#catalog?.flush();
  }
  // A history refusal is an answer from the frame. A transport failure carries
  // no text for the person and must never trigger another request. Reading the list
  // is this client's own doing, so only a picked entry has a refusal to tell.
  private historyRefused(task: Pending, notice: string) {
    const command = task.command;
    if (command.t !== "history") return;
    task.resolve(command.tabId);
    if (command.index === undefined && this.#latestHistory !== command.requestId) return;
    if (!this.#listed || this.#state.active !== command.tabId || !this.frame.visible) return;
    if (command.index === undefined) return this.patch({ history: undefined });
    this.patch({ history: undefined, error: notice });
    // Refresh the list once without retrying the jump at a possibly different address.
    this.history(command.tabId);
  }
  history(tabId: string, picked?: Pick<BrowserHistoryItem, "index" | "url">) {
    if (!this.#state.caps.history || this.frame.watch) return false;
    if (picked) this.patch({ error: undefined });
    const requestId = this.next();
    this.#latestHistory = requestId;
    void this.request({
      t: "history",
      tabId,
      requestId,
      ...(picked && { index: picked.index, url: picked.url }),
    }).catch(() => {
      if (
        this.#latestHistory !== requestId ||
        !this.#listed ||
        this.#state.active !== tabId ||
        !this.frame.visible
      )
        return;
      this.patch({ history: undefined, ...(picked && { error: "History is unavailable." }) });
    });
    return true;
  }
  zoom(tabId: string, factor?: number) {
    if (!this.#state.caps.zoom) return false;
    if (factor !== undefined) this.patch({ error: undefined });
    void this.request({
      t: "zoom",
      tabId,
      requestId: this.next(),
      ...(factor !== undefined ? { factor } : {}),
    }).catch(() => {
      if (factor !== undefined) this.patch({ error: "Zoom is unavailable." });
    });
    return true;
  }
  navigate(command: BrowserCommand) {
    const tabId =
      "surfaceId" in command && command.surfaceId
        ? this.guest(command.surfaceId)
        : this.#state.active;
    if (!tabId) return false;
    switch (command.type) {
      case "navigation.go":
        return this.send({ t: "navigate", tabId, url: command.url, typed: command.typed });
      case "navigation.reload":
        return this.send({ t: "reload", tabId, hard: command.ignoreCache });
      case "navigation.back":
        return this.send({ t: "back", tabId });
      case "navigation.forward":
        return this.send({ t: "forward", tabId });
      case "navigation.stop":
        return this.send({ t: "stop", tabId });
      // A jump requires the row shown by the picker. An index alone is ambiguous.
      case "navigation.goToHistory":
        return false;
      default:
        return false;
    }
  }
}
