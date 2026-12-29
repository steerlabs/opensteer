import { browserPageSite, hostedFavicon } from "@opensteer/protocol";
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
export type HostedBrowserPasskeyState =
  | {
      readonly kind: "offer";
      readonly tabId: string;
      readonly id: string;
      readonly op: "create" | "get";
      readonly origin: string;
      readonly rpId: string;
    }
  | {
      readonly kind: "notice";
      readonly tabId: string;
      readonly reason: "agent-script" | "unsupported";
      readonly rpId: string;
      readonly op: "create" | "get";
      readonly message: string;
    }
  | null;

interface ActiveHostedPasskey {
  readonly tabId: string;
  readonly id: string;
  readonly op: "create" | "get";
  readonly origin: string;
  readonly rpId: string;
  readonly documentId: string | undefined;
  readonly frameId: string | undefined;
  readonly kind: "offer" | "request";
  claimed: boolean;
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
  passkey?: HostedBrowserPasskeyState;
}
const empty = (): HostedBrowserState => ({
  phase: "idle",
  caps: {},
  tabs: [],
  active: null,
  passkey: null,
});
const unavailable = () => new Error("The browser is unavailable. Try again.");
const nothing = () => undefined;
const defaultAgentPasskeyNotice =
  "An agent ran script in this tab — reload the page to sign in with a passkey.";
const defaultUnsupportedPasskeyNotice =
  "Passkeys work when you open this tab in the Opensteer app on your Mac.";
const passkeyNoticeDurationMs = 8_000;

function committedHttpsUrlMatchesOrigin(
  committedUrl: string | undefined,
  origin: string,
): string | null {
  if (!committedUrl) return null;
  try {
    const parsed = new URL(committedUrl);
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      parsed.origin === origin
    )
      return parsed.href;
  } catch {
    /* Invalid URL is refused. */
  }
  return null;
}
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
  // Older viewers repeat the last tab icon in every list until the next icon event.
  readonly #carried = new Map<string, string>();
  readonly #moved = new Set<string>();
  readonly #watches = new Set<HostedBrowser>();
  #parent: HostedBrowser | undefined;
  #detached = false;
  #requested: string | undefined;
  /** Shown tabs without a page, which the Home was asked to take off its list. */
  readonly #missing = new Set<string>();
  #owner: string | null = null;
  #next = 0;
  #latestHistory: string | undefined;
  #activePasskey: ActiveHostedPasskey | null = null;
  #passkeyNoticeTimer: ReturnType<typeof setTimeout> | undefined;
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
        if (phase !== "live") this.clearPasskey(false);
        if (phase === "closed" || phase === "signedOut" || (watch && phase === "ended")) {
          this.#catalog?.dispose();
          for (const watcher of this.#watches) watcher.frame.signOut(phase === "closed");
          this.#state = empty();
          this.cancel();
        }
        this.patch({ phase });
        this.dropMissing();
      },
      (event) => this.receive(event),
      (startFailed) => {
        this.clearPasskey(false);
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
          download: undefined,
          switching: undefined,
          history: undefined,
          find: undefined,
          fullscreen: false,
          focused: false,
          painted: false,
          passkey: null,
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
  get client(): HostClient {
    return this.#client;
  }
  /** Whether the document shown now has named its tabs. Until then no page is on screen. */
  get listed() {
    return this.#listed;
  }
  /** Whether the document shown now names its tabs without this one. */
  lacks(tabId: string) {
    const id = this.guest(tabId);
    return (
      id !== undefined &&
      this.#listed &&
      this.#state.phase === "live" &&
      !this.#state.tabs.some((tab) => tab.id === id)
    );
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
    let lastNetwork = rawSnapshot(this.#client.getSnapshot()).network;
    this.frame.network(lastNetwork !== "offline");
    const syncNetwork = (force = false) => {
      const network = rawSnapshot(this.#client.getSnapshot()).network;
      if (network === lastNetwork && !force) return;
      lastNetwork = network;
      if (network === "offline") this.frame.network(false);
      else if (network === "online" || force) this.frame.network(true);
    };
    const check = () => {
      const snapshot = rawSnapshot(this.#client.getSnapshot());
      const owner = snapshot.user?.id;
      if (
        snapshot.session === "authentication-required" ||
        (owner && this.#owner && this.#owner !== owner)
      )
        this.signOut();
      else if (owner) this.#owner = owner;
      syncNetwork();
    };
    const unsubscribe = hostSnapshotStore(this.#client).subscribe(check);
    const stopLifecycle = this.#client.subscribeLifecycle?.((event) => {
      if (event === "network") syncNetwork(true);
    });
    check();
    return () => {
      stopLifecycle?.();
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
  preopen() {
    if (this.frame.watch) return;
    const snapshot = rawSnapshot(this.#client.getSnapshot());
    if (snapshot.session === "authentication-required") return;
    this.frame.preopen();
  }
  cancel() {
    for (const pending of this.#pending.values()) pending.reject(this.refusal());
    for (const reload of this.#reloads) reload();
  }
  private refusal() {
    return this.#state.phase === "capacity"
      ? new Error("No room for your browser right now. Try again later.")
      : unavailable();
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
  private committedPasskeyTab(tabId: string, origin: string) {
    if (
      !this.#listed ||
      this.#state.phase !== "live" ||
      this.frame.watch ||
      !this.frame.visible ||
      this.#state.active !== tabId ||
      this.#state.switching
    )
      return null;
    const tab = this.#state.tabs.find((row) => row.id === tabId);
    if (!tab || tab.pendingUrl || tab.loadError || tab.crashed || tab.popup) return null;
    const rawUrl = this.#state.caps.committedUrl ? tab.committedUrl : tab.url;
    const committedUrl = committedHttpsUrlMatchesOrigin(rawUrl, origin);
    if (!committedUrl) return null;
    return { tab, committedUrl };
  }
  private clearPasskeyNoticeTimer() {
    clearTimeout(this.#passkeyNoticeTimer);
    this.#passkeyNoticeTimer = undefined;
  }
  private clearPasskey(notifyFrame: boolean) {
    this.clearPasskeyNoticeTimer();
    const active = this.#activePasskey;
    this.#activePasskey = null;
    if (active) {
      if (active.frameId && this.frame.passkeys)
        void this.frame.passkeys
          .cancel({ frameId: active.frameId, requestId: active.id })
          .catch(() => undefined);
      if (notifyFrame) this.frame.send({ t: "passkey-cancel", tabId: active.tabId, id: active.id });
    }
    if (this.#state.passkey) this.patch({ passkey: null });
  }
  async claimPasskey(tabId: string, id: string): Promise<void> {
    const active = this.#activePasskey;
    if (
      !active ||
      active.tabId !== tabId ||
      active.id !== id ||
      this.#state.passkey?.kind !== "offer" ||
      this.#state.passkey.id !== id ||
      !this.frame.visible ||
      this.#state.active !== tabId
    )
      throw new Error("This passkey request is no longer active.");
    if (!this.frame.send({ t: "passkey-claim", tabId, id })) {
      this.clearPasskey(false);
      throw new Error("The passkey connection ended.");
    }
    active.claimed = true;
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
        const previous = new Map(state.tabs.map((tab) => [tab.id, tab]));
        for (const id of closed) this.#carried.delete(id);
        const tabs = event.tabs.map((tab) => {
          const old = previous.get(tab.id);
          if (
            old?.icon &&
            old.icon === tab.icon &&
            browserPageSite(old.committedUrl || old.url) !==
              browserPageSite(tab.committedUrl || tab.url)
          )
            this.#carried.set(tab.id, tab.icon);
          if (this.#carried.get(tab.id) !== tab.icon) this.#carried.delete(tab.id);
          const icon = this.#carried.has(tab.id)
            ? ""
            : old?.icon === tab.icon
              ? old.icon
              : (hostedFavicon(tab.icon) ?? "");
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
            icon,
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
        if (this.#activePasskey) {
          const activePk = this.#activePasskey;
          const match = this.committedPasskeyTab(activePk.tabId, activePk.origin);
          if (
            !match ||
            (activePk.documentId !== undefined && match.tab.documentId !== activePk.documentId)
          )
            this.clearPasskey(true);
        } else if (this.#state.passkey && this.#state.passkey.tabId !== event.active) {
          this.clearPasskey(false);
        }
        for (const id of ids) this.#missing.delete(id);
        if (created) pending?.resolve(created);
        if (confirmed) pending?.resolve(operation.tabId);
        if (
          first &&
          this.#requested &&
          ids.has(this.#requested) &&
          event.active !== this.#requested
        )
          this.select(this.#requested);
        this.dropMissing();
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
      case "tab-icon": {
        this.#carried.delete(event.id);
        const icon = hostedFavicon(event.icon) ?? "";
        const tabs = state.tabs.map((tab) => (tab.id === event.id ? { ...tab, icon } : tab));
        this.#catalog?.project(tabs, []);
        this.patch({ tabs });
        break;
      }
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
      case "passkey-offer": {
        const adapter = this.frame.passkeys;
        const match = this.committedPasskeyTab(event.tabId, event.origin);
        if (!adapter || !match) {
          this.frame.send({ t: "passkey-cancel", tabId: event.tabId, id: event.id });
          break;
        }
        if (this.#activePasskey?.id === event.id && this.#activePasskey.kind === "request") break;
        if (this.#activePasskey && this.#activePasskey.id !== event.id) this.clearPasskey(true);
        this.clearPasskeyNoticeTimer();
        this.#activePasskey = {
          tabId: event.tabId,
          id: event.id,
          op: event.op,
          origin: event.origin,
          rpId: event.rpId,
          documentId: match.tab.documentId,
          frameId: this.frame.frameId,
          kind: "offer",
          claimed: false,
        };
        this.patch({
          passkey: {
            kind: "offer",
            tabId: event.tabId,
            id: event.id,
            op: event.op,
            origin: event.origin,
            rpId: event.rpId,
          },
        });
        break;
      }
      case "passkey-request": {
        const adapter = this.frame.passkeys;
        const frameId = this.frame.frameId;
        const match = this.committedPasskeyTab(event.tabId, event.origin);
        if (!adapter || !frameId || !match) {
          this.frame.send({ t: "passkey-cancel", tabId: event.tabId, id: event.id });
          break;
        }
        if (this.#activePasskey?.id === event.id) {
          if (this.#activePasskey.kind === "request") break;
          if (
            !this.#activePasskey.claimed ||
            this.#activePasskey.tabId !== event.tabId ||
            this.#activePasskey.op !== event.op ||
            this.#activePasskey.origin !== event.origin ||
            this.#activePasskey.rpId !== event.rpId
          ) {
            this.clearPasskey(true);
            break;
          }
        } else if (this.#activePasskey) {
          this.clearPasskey(true);
        }
        this.clearPasskeyNoticeTimer();
        const activePk: ActiveHostedPasskey = {
          tabId: event.tabId,
          id: event.id,
          op: event.op,
          origin: event.origin,
          rpId: event.rpId,
          documentId: match.tab.documentId,
          frameId,
          kind: "request",
          claimed: true,
        };
        this.#activePasskey = activePk;
        if (this.#state.passkey) this.patch({ passkey: null });
        const clampedTimeoutMs = Math.max(1_000, Math.min(300_000, Math.round(event.timeoutMs)));
        void adapter
          .perform({
            frameId,
            requestId: event.id,
            op: event.op,
            origin: event.origin,
            committedUrl: match.committedUrl,
            rpId: event.rpId,
            options: event.options,
            timeoutMs: clampedTimeoutMs,
          })
          .then(
            (answer) => {
              if (this.#activePasskey !== activePk || this.frame.frameId !== frameId) return;
              this.#activePasskey = null;
              this.frame.send({
                t: "passkey-answer",
                tabId: event.tabId,
                id: event.id,
                ...("responseJson" in answer
                  ? { responseJson: answer.responseJson }
                  : {
                      errorName: answer.errorName,
                      ...(answer.errorMessage ? { errorMessage: answer.errorMessage } : {}),
                    }),
              });
            },
            () => {
              if (this.#activePasskey !== activePk) return;
              this.#activePasskey = null;
              this.frame.send({
                t: "passkey-answer",
                tabId: event.tabId,
                id: event.id,
                errorName: "NotAllowedError",
              });
            },
          );
        break;
      }
      case "passkey-withdrawn": {
        if (this.#activePasskey?.id === event.id) {
          const activePk = this.#activePasskey;
          this.#activePasskey = null;
          if (activePk.frameId && this.frame.passkeys)
            void this.frame.passkeys
              .cancel({ frameId: activePk.frameId, requestId: activePk.id })
              .catch(() => undefined);
          if (this.#state.passkey?.kind === "offer" && this.#state.passkey.id === event.id)
            this.patch({ passkey: null });
        }
        break;
      }
      case "passkey-notice": {
        if (
          this.frame.watch ||
          !this.frame.visible ||
          event.tabId !== state.active ||
          this.#activePasskey
        )
          break;
        this.clearPasskeyNoticeTimer();
        const text =
          event.message ||
          (event.reason === "agent-script"
            ? defaultAgentPasskeyNotice
            : defaultUnsupportedPasskeyNotice);
        this.patch({
          passkey: {
            kind: "notice",
            tabId: event.tabId,
            reason: event.reason,
            rpId: event.rpId,
            op: event.op,
            message: text,
          },
        });
        this.#passkeyNoticeTimer = setTimeout(() => {
          this.#passkeyNoticeTimer = undefined;
          if (this.#state.passkey?.kind === "notice") this.patch({ passkey: null });
        }, passkeyNoticeDurationMs);
        break;
      }
    }
    for (const listener of this.#events) listener(event);
  }
  get creating() {
    for (const task of this.#pending.values()) if (task.command.t === "new-tab") return true;
    return false;
  }
  /** The address of a pending launch, shown honestly in the toolbar before the browser lists tabs. */
  get openingUrl(): string | undefined {
    for (const task of this.#pending.values())
      if (task.command.t === "new-tab") return task.command.url;
    return undefined;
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
    if (!visible) this.clearPasskey(true);
    const wasVisible = this.frame.visible;
    this.frame.visibility(visible, focused, id);
    // A retained session already has its list. Wake strip reload subscribers
    // on reveal, since there need not be another list or phase change.
    if (!wasVisible && this.frame.visible && this.#listed) {
      // A first list received under a covered panel could not select then.
      if (!this.frame.watch && id && this.#state.tabs.some((tab) => tab.id === id)) this.select(id);
      this.patch({});
    }
    this.dropMissing();
    if (visible) this.flush();
  }
  /** A tab that closed while nobody looked has no page to show. The Home takes it off the list, once
   * the browser itself has said that it is gone. A pinned or sleeping tab keeps its place. */
  private dropMissing() {
    const id = this.#requested;
    if (id === undefined || this.frame.watch || !this.frame.visible || this.#missing.has(id))
      return;
    const tabId = this.id(id);
    const { tabs } = rawSnapshot(this.#client.getSnapshot());
    const row = tabs.get(tabId);
    if (!row || row.state === "asleep" || tabs.strip.pinned.includes(tabId) || !this.lacks(tabId))
      return;
    this.#missing.add(id);
    void this.#client.closeTabs([tabId]).catch(() => {});
  }
  select(id: string) {
    this.#requested = id;
    this.#missing.delete(id);
    this.dropMissing();
    if (this.#activePasskey && this.#activePasskey.tabId !== id) this.clearPasskey(true);
    else if (this.#state.passkey && this.#state.passkey.tabId !== id) this.clearPasskey(false);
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
        if (command.t === "new-tab") this.patch({});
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
      if (command.t === "new-tab") this.patch({});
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
          else reject(this.refusal());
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
