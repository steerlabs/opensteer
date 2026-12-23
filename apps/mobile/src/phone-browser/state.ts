import { KeyedStreamPublisher, keyedStreamBytes } from "@opensteer/protocol/keyed-stream";
import {
  browserPersonalTabUrlMaxLength,
  type BrowserTabRecord,
  type BrowserTabStreamMeta,
} from "@opensteer/protocol/browser-tabs";
import {
  BrowserSurfaceIdSchema,
  PageOpenUrlSchema,
  deriveBrowserSecurityState,
  classifyNavigationError,
  type BrowserNavigationError,
  type BrowserProfileId,
  type BrowserSecurityState,
  type BrowserTabHistory,
  type BrowserTabResidency,
  type TabId,
} from "@opensteer/core";
import type { LocalTabDescriptor } from "@opensteer/protocol/tabs";
import type {
  LocalProfileBinding,
  HeldLocalProfile,
  BrowserAttachTicketClaims,
  BrowserDialog,
  BrowserRuntimeServerMessage,
} from "@opensteer/protocol/browser";
import type {
  BrowserCapabilityReference,
  BrowserChannelId,
} from "@opensteer/protocol/browser-relay";
import {
  PhoneBrowserError,
  type NativeTabMetadata,
  type PhoneLifecycleState,
} from "./native-port.js";

export type PhoneTabState = "live-visible" | "live-covered" | "retained" | "discarded" | "closed";
export interface PhoneTab {
  readonly id: string;
  readonly sessionId: string;
  readonly order: number;
  readonly openerId: string | null;
  readonly deviceOwned: boolean;
  /**
   * The Home's count of how often this tab was closed and opened, as its page opened. A page of an
   * earlier count is of a tab that is gone. `metadata.generation` counts native pages.
   */
  readonly tabGeneration: number;
  metadata: NativeTabMetadata;
  lastDocumentId: string;
  state: PhoneTabState;
  dialog: BrowserDialog | null;
  /** What the open prompt suggests as its answer. */
  dialogDefault: string;
  presentationGeneration: number;
  editingContextId: string | null;
}
/** The same saved profile in the same storage. Native and the Home list its fields in any order. */
export function sameBinding(left: LocalProfileBinding, right: LocalProfileBinding): boolean {
  return (Object.keys(left) as (keyof LocalProfileBinding)[]).every(
    (key) => left[key] === right[key],
  );
}
export interface PhoneSession {
  readonly id: string;
  readonly identity: { kind: "fresh" } | { kind: "profile-local"; binding: LocalProfileBinding };
  readonly remote: BrowserAttachTicketClaims | null;
  readonly guestContextId: string | null;
  /** The original phone store stays local even when individual tabs are lent to viewers. */
  readonly localGuest?: { readonly sessionId: string; readonly ownerId: string | undefined };
  personOwned: boolean;
  readonly initialId: string;
  readonly storeHandle: string | null;
  allocationPermit: string | null;
  readonly tabs: Map<string, PhoneTab>;
  readonly channels: Set<BrowserChannelId>;
  readonly opened: Map<string, { fingerprint: string; outcome: Promise<string> }>;
  readonly closed: Set<string>;
  activeId: string | null;
  revision: number;
  closing: boolean;
}
export interface PhoneChannel {
  readonly id: BrowserChannelId;
  capability: BrowserCapabilityReference;
  readonly session: PhoneSession;
  readonly epoch: number;
  readonly claims: BrowserAttachTicketClaims;
  /** The tabs this channel's viewer follows; pictures of them travel only over the media link. */
  readonly subscriptions: Set<string>;
  readonly stream: PhoneTabStream;
  /** The Host's media streams started on this channel; their producers end with it. */
  readonly media: Set<number>;
  /** What native reported before this channel's snapshot went out; null once it has. */
  held: BrowserRuntimeServerMessage[] | null;
}
export function isLive(tab: PhoneTab): boolean {
  return tab.state === "live-visible" || tab.state === "live-covered";
}

export interface OpenLocalTabInput {
  tabId?: TabId;
  identity:
    | { kind: "guest"; guestContextId?: string; ownerId?: string }
    | { kind: "profile"; profileId: BrowserProfileId; binding?: LocalProfileBinding };
  url?: string;
  viewport?: { width: number; height: number };
  openerTabId?: TabId;
  /** Opens the page of a tab again that is of this generation: `PhoneTab.tabGeneration`. */
  generation?: number;
}
export interface LocalPopupOpened {
  openerTabId: string;
  tabId: string;
  url: string;
}

export type PhoneOfflineStanding = "online" | "offline-covered" | "offline-expired";

export interface PhoneTabPresentation {
  readonly surfaceId: string;
  readonly nativeGeneration: number;
  readonly state: PhoneTab["state"];
  readonly live: boolean;
  readonly mount: boolean;
  readonly title: string;
  readonly url: string;
  readonly loading: boolean;
  readonly navigationFailed: boolean;
  // Older presentation fixtures omit these. Manager snapshots always populate every field.
  readonly pendingUrl?: string | null;
  readonly progress?: number | null;
  readonly navigationError?: BrowserNavigationError | null;
  readonly residency?: BrowserTabResidency;
  readonly security?: BrowserSecurityState;
  readonly history?: BrowserTabHistory | null;
  readonly isGuest?: boolean;
  readonly profileId?: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly documentId: string;
  readonly geometryRevision: number;
  readonly dialog: PhoneTab["dialog"];
  readonly dialogDefault?: string;
  readonly offlineStanding: PhoneOfflineStanding;
  readonly offlineStandingUntil: number | null;
}
export type LocalPhoneTabPresentation = Required<PhoneTabPresentation>;
export interface PhonePresentationAdmission {
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly runtimeId: string;
  readonly bindingId: string | null;
  readonly targetControl: 1;
}

/** Maximum recently closed tab IDs retained per session for duplicate-event / close safety. */
export const maxClosedTabsPerSession = 512;

/** Maximum recently retired connection fence keys retained for replay protection. */
export const maxRetiredConnections = 256;

/** Inserts `value` into a FIFO-bounded Set, evicting the oldest entries past `limit`. */
export function rememberBounded(set: Set<string>, value: string, limit: number): void {
  if (set.has(value)) {
    set.delete(value);
    set.add(value);
    return;
  }
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function createPhoneSession(
  input: Pick<
    PhoneSession,
    | "id"
    | "identity"
    | "remote"
    | "personOwned"
    | "guestContextId"
    | "localGuest"
    | "initialId"
    | "storeHandle"
    | "allocationPermit"
  >,
): PhoneSession {
  return {
    ...input,
    tabs: new Map(),
    channels: new Set(),
    opened: new Map(),
    closed: new Set(),
    activeId: null,
    revision: 0,
    closing: false,
  };
}

export function normalizeMetadata(metadata: NativeTabMetadata): NativeTabMetadata {
  if (!metadata.navigationFailed && !metadata.navigationError) return metadata;
  const navigationError =
    metadata.navigationError ??
    classifyNavigationError({
      failedUrl: metadata.failedUrl ?? metadata.pendingUrl ?? metadata.url,
    });
  return {
    ...metadata,
    navigationError,
    navigationFailed: true,
    pendingUrl: null,
    progress: null,
    loading: false,
    url: navigationError.failedUrl,
  };
}

function navigationState(tab: PhoneTab) {
  const { navigationError = null, pendingUrl = null, progress = null } = tab.metadata;
  const native = tab.metadata.residency;
  const residency: BrowserTabResidency =
    navigationError?.kind === "crashed" || native === "crashed"
      ? "crashed"
      : isLive(tab)
        ? "live"
        : tab.state === "discarded"
          ? "discarded"
          : native === "sleeping" || native === "starting"
            ? native
            : "retained";
  return {
    pendingUrl: pendingUrl?.slice(0, 16384) ?? null,
    progress,
    navigationError,
    residency,
    security: deriveBrowserSecurityState(tab.metadata.url, navigationError),
    navigationFailed: navigationError !== null || tab.metadata.navigationFailed,
  };
}

function phoneTabPresentation(
  tab: PhoneTab,
  session: PhoneSession | undefined,
  offlineStanding: PhoneOfflineStanding,
): LocalPhoneTabPresentation {
  const identity = session?.identity;
  return {
    surfaceId: tab.id,
    nativeGeneration: tab.metadata.generation,
    state: tab.state,
    live: isLive(tab),
    mount: tab.state === "live-visible" && offlineStanding !== "offline-expired",
    title: tab.metadata.title,
    url: tab.metadata.url,
    loading: tab.metadata.loading,
    ...navigationState(tab),
    history: tab.metadata.history ?? null,
    isGuest: identity?.kind === "fresh",
    profileId: identity?.kind === "profile-local" ? identity.binding.profileId : null,
    canGoBack: tab.metadata.canGoBack,
    canGoForward: tab.metadata.canGoForward,
    documentId: tab.metadata.documentId,
    geometryRevision: tab.metadata.geometryRevision,
    dialog: tab.dialog,
    dialogDefault: tab.dialogDefault,
    offlineStanding,
    offlineStandingUntil: null,
  };
}

export function localDescriptor(
  tab: PhoneTab,
  session: PhoneSession,
  snapshot: LocalPhoneTabPresentation,
): LocalTabDescriptor {
  return {
    tabId: BrowserSurfaceIdSchema.parse(tab.id),
    profileId:
      session.identity.kind === "profile-local" ? session.identity.binding.profileId : null,
    guestContextId: session.guestContextId,
    openerTabId: tab.openerId ? BrowserSurfaceIdSchema.parse(tab.openerId) : null,
    generation: tab.tabGeneration,
    url: PageOpenUrlSchema.safeParse(snapshot.url).success ? snapshot.url : "about:blank",
    title: snapshot.title.slice(0, 1024),
    pendingUrl: snapshot.pendingUrl,
    progress: snapshot.progress,
    navigationError: snapshot.navigationError,
    residency: snapshot.residency,
  };
}

export function sameNavigationError(
  left: BrowserNavigationError | null | undefined,
  right: BrowserNavigationError | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind &&
    left.code === right.code &&
    left.failedUrl === right.failedUrl &&
    left.detail === right.detail
  );
}

function samePresentation(
  left: LocalPhoneTabPresentation,
  right: LocalPhoneTabPresentation,
): boolean {
  return (
    left.surfaceId === right.surfaceId &&
    left.nativeGeneration === right.nativeGeneration &&
    left.state === right.state &&
    left.live === right.live &&
    left.mount === right.mount &&
    left.title === right.title &&
    left.url === right.url &&
    left.loading === right.loading &&
    left.navigationFailed === right.navigationFailed &&
    left.pendingUrl === right.pendingUrl &&
    left.progress === right.progress &&
    sameNavigationError(left.navigationError, right.navigationError) &&
    left.residency === right.residency &&
    left.security === right.security &&
    left.history === right.history &&
    left.isGuest === right.isGuest &&
    left.profileId === right.profileId &&
    left.canGoBack === right.canGoBack &&
    left.canGoForward === right.canGoForward &&
    left.documentId === right.documentId &&
    left.geometryRevision === right.geometryRevision &&
    left.dialog === right.dialog &&
    left.offlineStanding === right.offlineStanding &&
    left.offlineStandingUntil === right.offlineStandingUntil
  );
}

/** Stable React snapshots and person intent have no dependency on a Host connection. */
export class LocalTabViews {
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly #presentations = new Map<string, LocalPhoneTabPresentation>();
  readonly #localIntents = new Map<string, Set<symbol>>();
  /** Tabs whose page here ended with them, until whoever sends this phone's tabs takes them. */
  readonly closed = new Set<TabId>();
  readonly #syncListeners = new Set<() => void>();
  readonly #popupListeners = new Set<(event: LocalPopupOpened) => void>();
  readonly #endedListeners = new Set<(tabId: TabId) => boolean>();
  #syncScheduled = false;
  #disposed = false;
  #defaultGuestId: string | null = null;

  sessionFor(
    identity: OpenLocalTabInput["identity"],
    id: TabId,
    sessions: ReadonlyMap<string, PhoneSession>,
    profiles: ReadonlyMap<string, HeldLocalProfile>,
    uuid: () => string,
  ): PhoneSession {
    let binding: LocalProfileBinding | undefined;
    let guestContextId: string | null = null;
    let localGuest: PhoneSession["localGuest"];
    if (identity.kind === "profile") {
      const held = [...profiles.values()].find(
        (entry) => entry.binding.profileId === identity.profileId,
      );
      if (
        held?.phase !== "ready" ||
        (identity.binding && held.binding.bindingId !== identity.binding.bindingId)
      )
        throw new PhoneBrowserError("forbidden", "The local profile binding is unavailable.");
      binding = held.binding;
    } else {
      // A remote viewer may currently hold the only tab. Reuse the local
      // store identity, never the viewer's session or its channel authority.
      const held = [...sessions.values()].find(
        (session) =>
          session.localGuest &&
          !session.closing &&
          (!session.remote || session.tabs.size > 0) &&
          session.localGuest.ownerId === identity.ownerId &&
          (identity.guestContextId === undefined
            ? session.localGuest.sessionId === this.#defaultGuestId
            : session.guestContextId === identity.guestContextId),
      );
      localGuest = held?.localGuest ?? { sessionId: "local-" + uuid(), ownerId: identity.ownerId };
      guestContextId = held?.guestContextId ?? identity.guestContextId ?? uuid();
      if (!guestContextId || guestContextId.length > 255)
        throw new PhoneBrowserError("forbidden", "Invalid Guest context.");
    }
    let session = [...sessions.values()].find(
      (session) =>
        !session.remote &&
        !session.closing &&
        (session.identity.kind === "fresh"
          ? session.localGuest === localGuest && localGuest !== undefined
          : session.identity.binding.bindingId === binding?.bindingId),
    );
    if (!session) {
      session = createPhoneSession({
        id: localGuest?.sessionId ?? "local-" + uuid(),
        ...(localGuest ? { localGuest } : {}),
        identity: binding ? { kind: "profile-local", binding } : { kind: "fresh" },
        guestContextId,
        initialId: id,
        personOwned: true,
        remote: null,
        allocationPermit: null,
        storeHandle: null,
      });
      if (identity.kind === "guest" && identity.guestContextId === undefined)
        this.#defaultGuestId = session.id;
    }
    return session;
  }

  getTabPresentation = (surfaceId: string): LocalPhoneTabPresentation | null =>
    this.#presentations.get(surfaceId) ?? null;

  subscribeTab = (surfaceId: string, listener: () => void): (() => void) => {
    let listeners = this.#listeners.get(surfaceId);
    if (!listeners) this.#listeners.set(surfaceId, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#listeners.delete(surfaceId);
    };
  };

  markLocalPresentation(surfaceId: string): () => void {
    if (!this.#presentations.has(surfaceId))
      throw new PhoneBrowserError("target-closed", "The local tab is not held.");
    const token = Symbol();
    let intents = this.#localIntents.get(surfaceId);
    if (!intents) this.#localIntents.set(surfaceId, (intents = new Set()));
    intents.add(token);
    return () => {
      intents.delete(token);
      if (!intents.size && this.#localIntents.get(surfaceId) === intents)
        this.#localIntents.delete(surfaceId);
    };
  }

  hasIntent(surfaceId: string): boolean {
    return this.#localIntents.has(surfaceId);
  }

  publish(
    tab: PhoneTab,
    session: PhoneSession | undefined,
    offlineStanding: PhoneOfflineStanding,
  ): void {
    if (tab.state === "closed") {
      this.#presentations.delete(tab.id);
      this.#localIntents.delete(tab.id);
      // The Home heard where an agent's page went from the page. Now this phone answers for its tab.
      if (!tab.deviceOwned) this.scheduleSync();
    } else {
      const previous = this.#presentations.get(tab.id);
      const next = phoneTabPresentation(tab, session, offlineStanding);
      if (previous && samePresentation(previous, next)) return;
      this.#presentations.set(tab.id, next);
      if (
        !tab.deviceOwned &&
        !next.isGuest &&
        (!previous || previous.title !== next.title || previous.url !== next.url)
      )
        this.scheduleSync();
      // Progress, history, and geometry are local paint updates. Sync only Host-relevant changes.
      if (
        tab.deviceOwned &&
        (!previous ||
          previous.title !== next.title ||
          previous.url !== next.url ||
          previous.pendingUrl !== next.pendingUrl ||
          previous.loading !== next.loading ||
          previous.navigationFailed !== next.navigationFailed ||
          !sameNavigationError(previous.navigationError, next.navigationError) ||
          previous.residency !== next.residency ||
          previous.nativeGeneration !== next.nativeGeneration)
      )
        this.scheduleSync();
    }
    for (const listener of this.#listeners.get(tab.id) ?? []) listener();
  }

  popupOpened(event: LocalPopupOpened): void {
    for (const listener of this.#popupListeners) listener(event);
  }

  onLocalSyncNeeded(listener: () => void): () => void {
    this.#syncListeners.add(listener);
    return () => this.#syncListeners.delete(listener);
  }

  onLocalPopupOpened(listener: (event: LocalPopupOpened) => void): () => void {
    this.#popupListeners.add(listener);
    return () => this.#popupListeners.delete(listener);
  }

  /** A page of this phone's closed itself. Whether its tab stays, without the page. */
  keepsTab(tabId: TabId): boolean {
    return [...this.#endedListeners].some((keeps) => keeps(tabId));
  }

  onLocalPageEnded(keeps: (tabId: TabId) => boolean): () => void {
    this.#endedListeners.add(keeps);
    return () => this.#endedListeners.delete(keeps);
  }

  scheduleSync(): void {
    if (this.#syncScheduled || this.#disposed) return;
    this.#syncScheduled = true;
    queueMicrotask(() => {
      this.#syncScheduled = false;
      if (!this.#disposed) for (const listener of this.#syncListeners) listener();
    });
  }

  dispose(): void {
    this.#disposed = true;
    this.#popupListeners.clear();
    this.#endedListeners.clear();
    this.#syncListeners.clear();
  }
}

/** Each remote channel owns its own delivery cursor. Local presentation never waits on it. */
export class PhoneTabStream {
  readonly publisher: KeyedStreamPublisher<BrowserTabRecord, BrowserTabStreamMeta>;
  #sending: Promise<void> | null = null;

  constructor(session: PhoneSession, generation: string) {
    this.publisher = new KeyedStreamPublisher<BrowserTabRecord, BrowserTabStreamMeta>({
      generation,
      ids: () => session.tabs.keys(),
      read: (id) => {
        const tab = session.tabs.get(id);
        if (!tab) return undefined;
        const metadata = tab.metadata;
        return {
          id: BrowserSurfaceIdSchema.parse(id),
          state: isLive(tab) ? "live" : "suspended",
          title: metadata.title.slice(0, 256),
          url:
            metadata.url.length <= browserPersonalTabUrlMaxLength
              ? metadata.url
              : "opensteer:unavailable-url",
          icon: null,
          order: tab.order,
          openerId: tab.openerId ? BrowserSurfaceIdSchema.parse(tab.openerId) : null,
          documentId: metadata.documentId || tab.lastDocumentId,
          geometryRevision: metadata.geometryRevision,
          loading: metadata.loading,
          ...navigationState(tab),
          ...(metadata.history ? { history: metadata.history } : {}),
          canGoBack: metadata.canGoBack,
          canGoForward: metadata.canGoForward,
          sizedByAgent: false,
        };
      },
      meta: () => ({
        activeId: session.activeId ? BrowserSurfaceIdSchema.parse(session.activeId) : null,
        inventoryRevision: session.revision,
      }),
      targetBytes: 64 * 1024,
      envelopeBytes: keyedStreamBytes({ type: "browser.tabs", stream: null }) - 4,
    });
  }

  async flush(send: (message: BrowserRuntimeServerMessage) => Promise<void>): Promise<void> {
    do {
      if (!this.#sending)
        this.#sending = this.#drain(send).finally(() => {
          this.#sending = null;
        });
      await this.#sending;
    } while (this.publisher.pending);
  }

  async #drain(send: (message: BrowserRuntimeServerMessage) => Promise<void>): Promise<void> {
    for (let frame = this.publisher.next(); frame; frame = this.publisher.next()) {
      try {
        await send({ type: "browser.tabs", stream: frame });
        this.publisher.settled(frame, true);
      } catch (error) {
        this.publisher.settled(frame, false);
        throw error;
      }
    }
  }
}

let nativeLifecycle: PhoneLifecycleState | null = null;
const lifecycleListeners = new Set<() => void>();

export function publishNativeLifecycle(state: PhoneLifecycleState): void {
  if (nativeLifecycle && state.seq <= nativeLifecycle.seq) return;
  nativeLifecycle = state;
  for (const listener of lifecycleListeners) listener();
}

export function resetNativeLifecycle(): void {
  if (!nativeLifecycle) return;
  nativeLifecycle = null;
  for (const listener of lifecycleListeners) listener();
}

export function subscribeNativeLifecycle(listener: () => void): () => void {
  lifecycleListeners.add(listener);
  return () => {
    lifecycleListeners.delete(listener);
  };
}

export function getNativeLifecyclePhase() {
  return nativeLifecycle?.phase ?? null;
}
