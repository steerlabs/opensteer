import { KeyedStreamReceiver } from "@opensteer/protocol/keyed-stream";
import {
  transitionReplayLedger,
  validateAttachTicketClaims,
} from "@opensteer/browser-core/attach-ticket-policy";
import { SessionCdpRouterError } from "@opensteer/browser-core/session-cdp-router";
import { BrowserSurfaceIdSchema, createLocalTabId, type TabId } from "@opensteer/core";
import { noHomeAddresses, ThisHomeAddressSet } from "@opensteer/shared/homeAddress";
import type { LocalTabDescriptor } from "@opensteer/protocol/tabs";
import {
  BrowserActionResultSchema,
  BrowserAttachTicketClaimsSchema,
  BrowserClientMessageSchema,
  BrowserContextCandidateSchema,
  BrowserRuntimeServerMessageSchema,
  BrowserSessionTabOpenCommandSchema,
  browserBasicInputAllows,
  browserHostMethods,
  browserTabPreviewLimits,
  type BrowserActionBindingSchema,
  type BrowserActionResult,
  type BrowserAttachTicketClaims,
  type BrowserClientMessage,
  type BrowserRuntimeServerMessage,
  type HeldLocalProfile,
  type LocalProfileBinding,
} from "@opensteer/protocol/browser";
import {
  BrowserRelayToHostMessageSchema,
  HostToBrowserRelayMessageSchema,
  type BrowserCapabilityLease,
  type BrowserCapabilityReference,
  type BrowserRelayToHostMessage,
} from "@opensteer/protocol/browser-relay";
import {
  sameRunnerAuxiliaryFence,
  type RunnerAuxiliaryFrameFence,
} from "@opensteer/protocol/runner-auxiliary";
import { z } from "zod";
import { decodeBase64Url } from "@opensteer/shared/base64url";
import { safeMessage } from "@opensteer/shared/safeMessage";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { ProtocolError } from "@opensteer/protocol";
import {
  BrowserResumeTabParametersSchema,
  pageBrowserTabs,
} from "@opensteer/protocol/browser-actions";
import { PhoneCdpSession } from "./cdp.js";
import { phoneBrowserDescriptor } from "./descriptor.js";
import {
  PhoneBrowserError,
  type NativeDocumentRef,
  type NativeIdentity,
  type NativeQualification,
  type NativeTabMetadata,
  type NativeTabRef,
  type PhoneBrowserNativeEvent,
  type PhoneBrowserNativePort,
  type PhoneLifecyclePhase,
  type PhoneLifecycleState,
  type PhoneRelayCommand,
} from "./native-port.js";
import {
  createPhoneSession,
  isLive,
  localDescriptor,
  maxClosedTabsPerSession,
  maxRetiredConnections,
  PhoneTabStream,
  normalizeMetadata,
  rememberBounded,
  LocalTabViews,
  type LocalPhoneTabPresentation,
  type LocalPopupOpened,
  type OpenLocalTabInput,
  type PhonePresentationAdmission,
  publishNativeLifecycle,
  resetNativeLifecycle,
  sameBinding,
  type PhoneChannel,
  type PhoneSession,
  type PhoneTab,
} from "./state.js";

export type {
  LocalPhoneTabPresentation,
  LocalPopupOpened,
  OpenLocalTabInput,
  PhonePresentationAdmission,
  PhoneTabPresentation,
} from "./state.js";

export interface PhoneBrowserClock {
  readonly now: () => number;
  readonly schedule: (deadline: number, callback: () => void) => () => void;
}
const systemClock: PhoneBrowserClock = {
  now: Date.now,
  schedule: (deadline, callback) => {
    const timer = setTimeout(callback, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  },
};
interface PhonePreviewIdentity {
  readonly deploymentId: string;
  readonly surfaceId: string;
  readonly generation: number;
  readonly documentId: string;
}

type TabOpening = { session: PhoneSession; latest?: NativeTabMetadata; tabGeneration?: number };
type AgentAction = Extract<BrowserClientMessage, { type: "agent.action" }>;
type AgentAttachment = {
  channel: PhoneChannel;
  actorToken: string;
  backend: "actions" | "cdp";
};
type CoveredOwner = { channel: PhoneChannel; attachmentId: string };

const sanitizedAttachSchema = HostToBrowserRelayMessageSchema.options
  .find(
    (option): option is Extract<typeof option, { shape: { attachTicket: unknown } }> =>
      "attachTicket" in option.shape,
  )!
  .omit({ attachTicket: true })
  .extend({ attachHandle: z.string().min(1) });
const openParametersSchema = BrowserSessionTabOpenCommandSchema.omit({
  type: true,
  sessionId: true,
}).extend({ surfaceId: BrowserSurfaceIdSchema.optional() });
const closeParametersSchema = z.strictObject({
  surfaceId: BrowserSurfaceIdSchema,
  inventoryRevision: z.number().int().nonnegative(),
  durable: z.boolean().optional(),
});
const unavailableLocalProfileReasons = new Set([
  "profile-storage-missing",
  "profile-missing",
  "profile-binding-mismatch",
  "profile-deleted",
  "profile-erasing",
  "profile-unavailable",
  "profile-manifest-missing",
  "profile-manifest-corrupt",
]);

export class PhoneBrowserManager {
  readonly #native: PhoneBrowserNativePort;
  readonly #clock: PhoneBrowserClock;
  readonly #uuid: () => string;
  readonly #deploymentId: string;
  readonly #runnerId: string;
  readonly #savedStreams = new WeakMap<
    PhoneChannel,
    { receiver: KeyedStreamReceiver<{ id: string }, Record<string, never>>; adopted: Set<string> }
  >();
  readonly #sessions = new Map<string, PhoneSession>();
  readonly #sessionStarts = new Map<string, Promise<PhoneSession>>();
  readonly #initialOperations = new Map<string, string>();
  readonly #channels = new Map<string, PhoneChannel>();
  readonly #tabs = new Map<string, PhoneTab>();
  readonly #profiles = new Map<string, HeldLocalProfile>();
  readonly #erasingProfiles = new Set<string>();
  readonly #pendingProfileCommit = new Set<string>();
  readonly #profileListeners = new Set<() => void>();
  #readyProfileIds: ReadonlySet<string> = new Set();
  readonly #attachments = new Map<string, AgentAttachment>();
  readonly #cdp = new Map<string, Promise<PhoneCdpSession>>();
  /** Where the person acts as themselves, as the Home last told this phone (`home.addresses`). */
  #homeAddresses = new ThisHomeAddressSet(noHomeAddresses);
  readonly #local = new LocalTabViews();
  readonly #lanes = new Map<string, Promise<unknown>>();
  readonly #tabWork = new Map<string, Set<Promise<unknown>>>();
  readonly #tabTurns = new Map<string, number>();
  readonly #retaining = new Set<string>();
  readonly #inputSequences = new Map<string, { generation: number; sequence: number }>();
  readonly #dialogAnswers = new WeakMap<PhoneTab, Map<string, "pending" | "answered">>();
  readonly #actionRequests = new Map<string, Promise<void>>();
  readonly #opening = new Map<string, TabOpening>();
  readonly #clipboard = new Map<string, { tab: PhoneTab; documentId: string }>();
  readonly #retiredConnections = new Set<string>();
  #inventoryConnection: string | null = null;
  readonly #unsubscribe: () => void;
  #identity: NativeIdentity | null = null;
  #qualification: NativeQualification | null = null;
  #capability: BrowserCapabilityLease | null = null;
  #capabilityHighWater = 0;
  #connection: { fence: RunnerAuxiliaryFrameFence; deadline: number } | null = null;
  #epoch: number;
  #abort = new AbortController();
  #cancelLease: (() => void) | null = null;
  #lifecyclePhase: PhoneLifecyclePhase = "active";
  #lifecycleSeq = -1;
  #wake: (() => void) | null = null;
  #disposed = false;
  #disposal: Promise<void> | null = null;
  #visible: string | null = null;
  #covered: { tabId: string; owner: CoveredOwner | null } | null = null;
  #visibleHostId: string | null = null;
  /** The view the person's page belongs in, until another page or none is shown. */
  #wantedHostId: string | null = null;
  #presentationTurn: Promise<unknown> = Promise.resolve();

  constructor(input: {
    native: PhoneBrowserNativePort;
    deploymentId: string;
    runnerId: string;
    clock?: PhoneBrowserClock;
    uuid: () => string;
  }) {
    this.#native = input.native;
    this.#deploymentId = input.deploymentId;
    this.#runnerId = input.runnerId;
    this.#clock = input.clock ?? systemClock;
    this.#uuid = input.uuid;
    this.#epoch = this.#native.fence("initialize");
    this.#unsubscribe = this.#native.onEvent((event) => this.handleEvent(event));
  }

  async initialize(): Promise<void> {
    const current = this.#native.currentLifecycle?.();
    if (current && current.seq > this.#lifecycleSeq) this.#publishLifecycle(current);
    if (this.#lifecycleSeq < 0) this.#lifecycleSeq = 0;
    while (!this.#disposed) {
      if (this.#lifecyclePhase !== "active") {
        await this.#nextActive();
        continue;
      }
      let epoch = this.#epoch;
      try {
        const identity = await this.#bounded(
          epoch,
          () =>
            this.#native.initialize({
              epoch,
              deploymentId: this.#deploymentId,
              runnerId: this.#runnerId,
            }),
          undefined,
          false,
          { mayAdvanceEpoch: true },
        );
        epoch = this.#adoptEpoch(identity.epoch);
        this.#identity = identity;
        await this.#readProfiles(epoch);
        void this.#qualify();
        return;
      } catch (error) {
        if (!this.#movedOn(epoch) || this.#disposed) throw error;
      }
    }
    this.#assertEpoch(this.#epoch);
  }

  /**
   * Proves what agents can do here, for the Home. The person's own pages never wait for it. It fails
   * rather than disturb a person who is typing, and is tried again on the next return to the app.
   */
  async #qualify(): Promise<void> {
    while (!this.#disposed && !this.descriptor) {
      if (this.#lifecyclePhase !== "active") {
        await this.#nextActive();
        continue;
      }
      const epoch = this.#epoch;
      const input = { epoch, deploymentId: this.#deploymentId, runnerId: this.#runnerId };
      const test = this.#native.qualify(input);
      try {
        const qualification = await this.#bounded(epoch, () => test, 60_000, false, {
          mayAdvanceEpoch: true,
        });
        this.#adoptEpoch(qualification.epoch);
        this.#qualification = qualification;
        await this.#inventory();
      } catch {
        // Never two at once: native has one covered place, and the last test may still hold it.
        await test.catch(() => undefined);
        if (this.#movedOn(epoch)) continue;
      }
      if (!this.descriptor) await this.#nextActive();
    }
  }

  #nextActive(): Promise<void> {
    return new Promise((resolve) => (this.#wake = resolve));
  }

  #adoptEpoch(epoch: number | undefined): number {
    const current = this.#native.currentEpoch?.() ?? epoch;
    if (current !== undefined && current > this.#epoch) this.#epoch = current;
    return this.#epoch;
  }

  get descriptor() {
    return this.#qualification ? phoneBrowserDescriptor(this.#qualification) : undefined;
  }

  get runnerId(): string {
    return this.#runnerId;
  }

  readyLocalProfileIds(): ReadonlySet<string> {
    return this.#readyProfileIds;
  }

  onLocalProfilesChanged(listener: () => void): () => void {
    this.#profileListeners.add(listener);
    return () => {
      this.#profileListeners.delete(listener);
    };
  }

  #syncReadyProfiles(): void {
    const next = new Set<string>();
    if (!this.#disposed) {
      for (const entry of this.#profiles.values()) {
        if (entry.phase === "ready" && !this.#erasingProfiles.has(entry.binding.bindingId)) {
          next.add(entry.binding.profileId);
        }
      }
    }
    if (
      next.size === this.#readyProfileIds.size &&
      [...next].every((id) => this.#readyProfileIds.has(id))
    ) {
      return;
    }
    this.#readyProfileIds = next;
    for (const listener of this.#profileListeners) {
      try {
        listener();
      } catch {
        // Profile listeners never disrupt phone browser operations.
      }
    }
  }

  /** Read-only sizes of long-session tracking structures. */
  getResourceStats(): {
    readonly tabTurns: number;
    readonly lanes: number;
    readonly tabWork: number;
    readonly retiredConnections: number;
    readonly maxSessionClosed: number;
  } {
    let maxSessionClosed = 0;
    for (const session of this.#sessions.values()) {
      if (session.closed.size > maxSessionClosed) maxSessionClosed = session.closed.size;
    }
    return {
      tabTurns: this.#tabTurns.size,
      lanes: this.#lanes.size,
      tabWork: this.#tabWork.size,
      retiredConnections: this.#retiredConnections.size,
      maxSessionClosed,
    };
  }

  getTabPresentation = this.#local.getTabPresentation;

  dismissDownload(tabId: string, downloadId: string): void {
    const tab = this.#tabs.get(tabId);
    if (tab?.downloads?.[0]?.downloadId !== downloadId) return;
    tab.downloads.shift();
    this.#publishTab(tab);
  }

  hasLiveSession(sessionId: string): boolean {
    return (
      !this.#disposed &&
      this.#lifecyclePhase === "active" &&
      !!this.#sessions.get(sessionId)?.channels.size
    );
  }

  localPresentation(deploymentId: string, surfaceId: string): PhonePresentationAdmission | null {
    const tab = this.#tabs.get(surfaceId);
    const session = tab && this.#sessions.get(tab.sessionId);
    if (deploymentId !== this.#deploymentId || !tab || !session || !this.#identity) return null;
    const identity = session.identity;
    return {
      sessionId: session.id,
      surfaceId,
      runtimeId: this.#identity.runtimeId,
      bindingId: identity.kind === "profile-local" ? identity.binding.bindingId : null,
      targetControl: 1,
    };
  }

  onLocalSyncNeeded(listener: () => void): () => void {
    return this.#local.onLocalSyncNeeded(listener);
  }

  onLocalPopupOpened(listener: (event: LocalPopupOpened) => void): () => void {
    return this.#local.onLocalPopupOpened(listener);
  }

  /** Asked when a page of this phone's closes itself: true when its tab stays in the list. */
  onLocalPageEnded(keeps: (tabId: TabId) => boolean): () => void {
    return this.#local.onLocalPageEnded(keeps);
  }

  listLocalTabs(
    includeManaged = false,
  ): readonly (LocalPhoneTabPresentation & { readonly managed?: true })[] {
    return [...this.#tabs.values()].flatMap((tab) => {
      const view = this.getTabPresentation(tab.id);
      if (!view || (!tab.deviceOwned && (!includeManaged || view.isGuest))) return [];
      return [tab.deviceOwned ? view : { ...view, managed: true as const }];
    });
  }

  /** Of the tab whose page of this phone's own runs here, or is on its way. Undefined with none. */
  tabGeneration(surfaceId: string): number | undefined {
    const tab = this.#tabs.get(surfaceId);
    if (tab) return tab.deviceOwned ? tab.tabGeneration : undefined;
    const opening = this.#opening.get(surfaceId);
    return opening?.session.closed.has(surfaceId) ? undefined : opening?.tabGeneration;
  }

  /** What each page running here shows now. */
  describeLocalTabs(): LocalTabDescriptor[] {
    return this.listLocalTabs().map((snapshot): LocalTabDescriptor => {
      const tab = this.#tabs.get(snapshot.surfaceId)!;
      return localDescriptor(tab, this.#requireSession(tab.sessionId), snapshot);
    });
  }

  /** The tabs that closed with their page here since this was last asked. */
  takeLocalClosures(): TabId[] {
    const closed = [...this.#local.closed];
    this.#local.closed.clear();
    return closed;
  }

  async openLocalTab(input: OpenLocalTabInput): Promise<LocalPhoneTabPresentation> {
    if (this.#disposed || !this.#identity || this.#lifecyclePhase === "background")
      throw new PhoneBrowserError("target-suspended", "The phone browser is unavailable.");
    const id = input.tabId
      ? BrowserSurfaceIdSchema.parse(input.tabId)
      : typeof globalThis.crypto?.randomUUID === "function"
        ? createLocalTabId()
        : BrowserSurfaceIdSchema.parse("bsf_" + this.#uuid());
    if (this.#tabs.has(id) || this.#opening.has(id))
      throw new PhoneBrowserError("target-closed", "The tab ID was already used.");
    const url = phoneNavigationUrl(input.url ?? "about:blank");
    if (input.identity.kind === "profile" && input.identity.binding)
      this.#assertBinding(input.identity.binding);
    const session = this.#local.sessionFor(
      input.identity,
      id,
      this.#sessions,
      this.#profiles,
      this.#uuid,
    );
    const binding =
      session.identity.kind === "profile-local" ? session.identity.binding : undefined;
    if (binding) {
      this.#assertBinding(binding);
      this.#assertProfileAvailable(session);
    }
    // A reopened tab reuses the profile's existing session; clear its earlier close mark first.
    if (input.generation !== undefined) session.closed.delete(id);
    this.#sessions.set(session.id, session);
    const { generation: tabGeneration = 1 } = input;
    const opening: TabOpening = { session, tabGeneration };
    this.#opening.set(id, opening);
    try {
      let metadata: NativeTabMetadata;
      try {
        metadata = await this.#asPerson(() =>
          this.#native.createLocalTab({
            epoch: this.#epoch,
            deploymentId: this.#deploymentId,
            runnerId: this.#runnerId,
            sessionId: session.id,
            tabId: id,
            ...(binding ? { binding } : {}),
            state: "retained",
            viewport: input.viewport ?? { width: 390, height: 760 },
            url,
          }),
        );
      } catch (error) {
        if (
          binding &&
          error instanceof PhoneBrowserError &&
          error.reason !== undefined &&
          unavailableLocalProfileReasons.has(error.reason)
        ) {
          this.#pendingProfileCommit.delete(binding.bindingId);
          if (this.#profiles.get(binding.bindingId)?.phase === "ready") {
            this.#profiles.delete(binding.bindingId);
            this.#syncReadyProfiles();
          }
        }
        throw error;
      }
      if (
        this.#disposed ||
        session.closing ||
        this.#sessions.get(session.id) !== session ||
        session.closed.has(id) ||
        (binding && this.#profileErased(binding))
      ) {
        await this.#native.destroyTab({
          epoch: this.#epoch,
          sessionId: session.id,
          tabId: id,
          generation: metadata.generation,
        });
        throw new PhoneBrowserError("target-closed", "The tab closed while opening.");
      }
      if (binding) {
        this.#profiles.set(binding.bindingId, { phase: "ready", binding });
        this.#syncReadyProfiles();
      }
      const tab = this.#newTab(
        session,
        id,
        openingMetadata(opening, metadata),
        input.openerTabId ?? null,
        undefined,
        true,
        "retained",
        tabGeneration,
      );
      const presentation = this.getTabPresentation(tab.id);
      if (!presentation)
        throw new PhoneBrowserError("target-closed", "The tab closed while opening.");
      return presentation;
    } finally {
      this.#opening.delete(id);
      // With a page or without one, what there is to tell the Home of the tab can change.
      this.#local.scheduleSync();
      if (
        !session.tabs.size &&
        ![...this.#opening.values()].some((entry) => entry.session === session)
      )
        this.#sessions.delete(session.id);
    }
  }

  /** Closes a tab, or one still opening. */
  async closeLocalTab(surfaceId: string): Promise<void> {
    const tab = this.#tabs.get(surfaceId);
    if (tab) return this.#closeTab(this.#requireSession(tab.sessionId), tab, false, true);
    this.#cancelLocalOpening(surfaceId);
  }

  #markSessionClosed(session: PhoneSession, tabId: string): void {
    rememberBounded(session.closed, tabId, maxClosedTabsPerSession);
  }

  #cancelLocalOpening(id: string): void {
    const session = this.#opening.get(id)?.session;
    if (session && !session.remote) this.#markSessionClosed(session, id);
  }

  async applyHostClosedTabs(tabIds: readonly TabId[]): Promise<void> {
    await Promise.all(
      tabIds.map(async (id) => {
        const tab = this.#tabs.get(id);
        if (tab?.deviceOwned)
          await this.#closeTab(this.#requireSession(tab.sessionId), tab, false, false);
        else this.#cancelLocalOpening(id);
      }),
    );
  }

  #profileErased(binding: LocalProfileBinding): boolean {
    return (
      this.#erasingProfiles.has(binding.bindingId) ||
      this.#profiles.get(binding.bindingId)?.phase === "deleted"
    );
  }

  #assertProfileAvailable(claims: Pick<PhoneSession, "identity">): void {
    if (claims.identity.kind === "profile-local" && this.#profileErased(claims.identity.binding))
      throw new PhoneBrowserError("target-closed", "The browser profile has been erased.");
  }

  subscribeTab = this.#local.subscribeTab;

  markLocalPresentation(surfaceId: string): () => void {
    return this.#local.markLocalPresentation(surfaceId);
  }

  isPreviewCurrent(input: PhonePreviewIdentity): boolean {
    const tab = this.#tabs.get(input.surfaceId);
    const session = tab && this.#sessions.get(tab.sessionId);
    const identity = session?.identity;
    return (
      !this.#disposed &&
      this.#lifecyclePhase === "active" &&
      input.deploymentId === this.#deploymentId &&
      !!tab &&
      tab.state !== "closed" &&
      tab.state !== "discarded" &&
      !tab.dialog &&
      !tab.metadata.loading &&
      !tab.metadata.pendingUrl &&
      !tab.metadata.navigationFailed &&
      !tab.metadata.navigationError &&
      /^https?:\/\//u.test(tab.metadata.url) &&
      !session?.closing &&
      identity?.kind === "profile-local" &&
      !!identity.binding.bindingId &&
      !this.#profileErased(identity.binding) &&
      !!input.documentId &&
      tab.metadata.generation === input.generation &&
      tab.metadata.documentId === input.documentId
    );
  }

  async captureLocalPreview(surfaceId: string): Promise<
    | {
        readonly uri: string;
        readonly bytes: Uint8Array;
        readonly width: number;
        readonly height: number;
        readonly deploymentId: string;
        readonly generation: number;
        readonly documentId: string;
      }
    | {
        readonly protected: true;
        readonly deploymentId: string;
        readonly generation: number;
        readonly documentId: string;
      }
    | null
  > {
    const tab = this.#localTab(surfaceId);
    if (!tab || typeof this.#native.capturePreview !== "function") return null;
    const { generation, documentId, url } = tab.metadata;
    const deploymentId = this.#deploymentId;
    const identity = { deploymentId, surfaceId, generation, documentId };
    if (!this.isPreviewCurrent(identity)) return null;
    const epoch = this.#epoch;
    try {
      const result = await this.#native.capturePreview({
        epoch,
        surfaceId,
        maxWidth: 512,
        quality: 75,
        expectedGeneration: generation,
        expectedDocumentId: documentId,
        expectedUrl: url,
      });
      if (
        !result ||
        epoch !== this.#epoch ||
        this.#tabs.get(surfaceId) !== tab ||
        tab.metadata.url !== url ||
        !this.isPreviewCurrent(identity)
      )
        return null;
      if ("protected" in result && result.protected) {
        return {
          protected: true,
          deploymentId,
          generation,
          documentId,
        };
      }
      if (!("base64" in result) || !result.base64) return null;
      // Hermes doesn't always expose atob. Native returns padded standard Base64.
      const bytes = decodeBase64Url(
        result.base64
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replace(/={1,2}$/u, ""),
      );
      return {
        uri: `data:image/jpeg;base64,${result.base64}`,
        bytes,
        width: result.width,
        height: result.height,
        deploymentId,
        generation,
        documentId,
      };
    } catch {
      return null;
    }
  }

  #publishLifecycle(state: PhoneLifecycleState): void {
    this.#lifecyclePhase = state.phase;
    this.#lifecycleSeq = state.seq;
    publishNativeLifecycle(state);
    if (state.phase === "active") {
      this.#wake?.();
      this.#wake = null;
    }
  }

  async #handleLifecycle(state: PhoneLifecycleState): Promise<void> {
    if (state.seq <= this.#lifecycleSeq) return;
    const previous = this.#lifecyclePhase;
    this.#publishLifecycle(state);
    if (previous === state.phase || state.phase === "active") return;
    this.#retireConnection();
    // Native already applied the phase. Advance the shared epoch without setting native foreground.
    await this.#invalidate(
      state.phase === "background" ? "lifecycle-background" : "lifecycle-interrupted",
    );
  }

  /**
   * Shows the person's page in a view, and keeps at it while the connection comes and goes: the page
   * is this phone's own, and showing it again changes nothing if it is already there. It ends
   * quietly once the view or the app is no longer in front, since each says so again on its return.
   */
  async presentTab(admission: PhonePresentationAdmission, hostId: string): Promise<void> {
    this.#wantedHostId = hostId;
    for (;;) {
      const epoch = this.#epoch;
      const { signal } = this.#abort;
      try {
        await this.#present(admission, hostId);
        return;
      } catch (error) {
        if (this.#wantedHostId !== hostId || this.#lifecyclePhase !== "active") return;
        if (error instanceof PhoneBrowserError && error.reason === "host-not-ready") return;
        if (!signal.aborted && !this.#movedOn(epoch)) throw error;
      }
    }
  }

  async #present(admission: PhonePresentationAdmission, hostId: string): Promise<void> {
    const epoch = this.#epoch;
    const current = this.localPresentation(this.#deploymentId, admission.surfaceId);
    if (
      !current ||
      admission.sessionId !== current.sessionId ||
      admission.runtimeId !== current.runtimeId ||
      admission.targetControl !== current.targetControl ||
      admission.bindingId !== current.bindingId
    )
      throw new PhoneBrowserError("forbidden", "The local presentation is no longer current.");
    const session = this.#requireSession(admission.sessionId);
    const tab = this.#requireTab(session, admission.surfaceId);
    const turn = this.#presentationTurn.then(async () => {
      this.#assertEpoch(epoch);
      const canMount = () => this.#lifecyclePhase === "active" && this.#tabs.get(tab.id) === tab;
      if (!canMount())
        throw new PhoneBrowserError("target-suspended", "The browser tab cannot be mounted now.");
      const previous = this.#visible ? this.#tabs.get(this.#visible) : undefined;
      // Native puts the last page away as it shows this one.
      if (previous && previous !== tab) await this.#retain(previous, true);
      this.#assertEpoch(epoch);
      if (!canMount())
        throw new PhoneBrowserError("target-suspended", "The browser tab cannot be mounted now.");
      this.#visibleHostId = hostId;
      if (this.#covered?.tabId === tab.id) this.#covered = null;
      this.#visible = tab.id;
      try {
        await this.#makeLive(tab, "live-visible", () =>
          this.#native.mountTab({
            ...this.#ref(tab),
            hostId,
            presentationGeneration: ++tab.presentationGeneration,
            interactive: true,
          }),
        );
        await this.#publish(session);
      } catch (error) {
        if (epoch === this.#epoch && !isLive(tab)) {
          this.#visible = null;
          this.#visibleHostId = null;
        }
        throw error;
      }
    });
    // A fence ends the wait first; the turn itself then ends unheard.
    this.#presentationTurn = turn.catch(() => undefined);
    await this.#bounded(epoch, () => turn);
  }

  async hideTab(surfaceId: string, hostId?: string): Promise<void> {
    if (!hostId || this.#wantedHostId === hostId) this.#wantedHostId = null;
    await this.#coveredTurn(async () => {
      if (hostId && this.#visibleHostId !== hostId) return;
      const tab = this.#tabs.get(surfaceId);
      if (!tab || this.#visible !== surfaceId) return;
      this.#visibleHostId = null;
      await this.#retain(tab);
      await this.#publish(this.#requireSession(tab.sessionId));
    });
  }

  #localTab(surfaceId: string): PhoneTab | undefined {
    const tab = this.#tabs.get(surfaceId);
    return tab &&
      this.#lifecyclePhase === "active" &&
      tab.state === "live-visible" &&
      this.#visible === surfaceId &&
      !this.#retaining.has(surfaceId)
      ? tab
      : undefined;
  }

  #requireLocalTab(surfaceId: string): PhoneTab {
    const tab = this.#localTab(surfaceId);
    if (!tab)
      throw new PhoneBrowserError("target-suspended", "The local browser tab is unavailable.");
    return tab;
  }

  /**
   * Asks this phone for what the person wants. A refusal for an old connection never ran, so it is
   * asked again under the current one.
   */
  async #asPerson<Result>(ask: () => Promise<Result>): Promise<Result> {
    for (;;) {
      const epoch = this.#epoch;
      try {
        return await ask();
      } catch (error) {
        const stale = error instanceof PhoneBrowserError && error.reason === "stale-epoch";
        if (!stale || this.#disposed || !this.#movedOn(epoch)) throw error;
      }
    }
  }

  /** Whether the connection changed since `epoch`. Native knows first, before its event arrives. */
  #movedOn(epoch: number): boolean {
    this.#epoch = Math.max(this.#epoch, this.#native.currentEpoch?.() ?? 0);
    return this.#epoch !== epoch;
  }

  async #navigateLocal(
    surfaceId: string,
    input: Pick<
      Parameters<PhoneBrowserNativePort["navigate"]>[0],
      "kind" | "url" | "historyIndex" | "ignoreCache" | "navigationId"
    >,
  ): Promise<void> {
    await this.#asPerson(async () =>
      this.#native.navigate({ ...this.#ref(this.#requireLocalTab(surfaceId)), ...input }),
    );
  }

  async go(surfaceId: string, url: string): Promise<void> {
    await this.#navigateLocal(surfaceId, {
      kind: "go",
      url: phoneNavigationUrl(url),
      navigationId: this.#uuid(),
    });
  }

  async goBack(surfaceId: string): Promise<void> {
    const tab = this.#localTab(surfaceId);
    if (tab?.metadata.canGoBack) await this.#navigateLocal(surfaceId, { kind: "back" });
  }

  async goForward(surfaceId: string): Promise<void> {
    const tab = this.#requireLocalTab(surfaceId);
    if (tab.metadata.canGoForward) await this.#navigateLocal(surfaceId, { kind: "forward" });
  }

  async goToHistory(surfaceId: string, index: number): Promise<void> {
    if (!Number.isSafeInteger(index) || index < 0)
      throw new PhoneBrowserError("not-actionable", "Invalid history position.");
    await this.#navigateLocal(surfaceId, { kind: "goToHistory", historyIndex: index });
  }

  async reload(surfaceId: string, options?: { readonly ignoreCache?: boolean }): Promise<void> {
    await this.#navigateLocal(surfaceId, {
      kind: "reload",
      ...(options?.ignoreCache === undefined ? {} : { ignoreCache: options.ignoreCache }),
    });
  }

  async stop(surfaceId: string): Promise<void> {
    await this.#navigateLocal(surfaceId, { kind: "stop" });
  }

  async respondDialog(
    surfaceId: string,
    input: { readonly dialogId: string; readonly accept: boolean; readonly promptText?: string },
  ): Promise<void> {
    const tab = this.#requireLocalTab(surfaceId);
    await this.#dialog(tab, input.dialogId, input.accept, input.promptText);
  }

  async eraseDeployment(): Promise<readonly HeldLocalProfile[]> {
    await this.#dispose("deployment-removed");
    const entries = await this.#native.eraseDeployment({
      epoch: this.#epoch,
      deploymentId: this.#deploymentId,
    });
    this.#profiles.clear();
    this.#pendingProfileCommit.clear();
    for (const entry of entries) this.#profiles.set(entry.binding.bindingId, entry);
    this.#syncReadyProfiles();
    return entries;
  }

  dispose(): Promise<void> {
    return this.#dispose("disposed");
  }

  #dispose(reason: "disposed" | "deployment-removed"): Promise<void> {
    if (this.#disposal) return this.#disposal;
    this.#disposed = true;
    this.#pendingProfileCommit.clear();
    this.#syncReadyProfiles();
    this.#local.dispose();
    this.#unsubscribe();
    this.#wake?.();
    this.#wake = null;
    this.#retireConnection();
    this.#disposal = this.#invalidate(reason);
    if (this.#lifecycleSeq >= 0) resetNativeLifecycle();
    return this.#disposal;
  }

  async handleEvent(event: PhoneBrowserNativeEvent): Promise<void> {
    if (this.#disposed) return;
    if (event.type === "lifecycle") {
      await this.#handleLifecycle(event);
      return;
    }
    if (event.type === "connection") {
      if (event.state === "offline") {
        const nativeFenced = event.epoch !== undefined;
        if (event.epoch !== undefined && event.epoch > this.#epoch) this.#epoch = event.epoch;
        if (
          !this.#connection ||
          !event.fence ||
          !sameRunnerAuxiliaryFence(this.#connection.fence, event.fence)
        )
          return;
        this.#retireConnection();
        const nativeParked = event.parked === true;
        await this.#invalidate("connection-lost", {
          nativeParked,
          nativeFenced,
        });
        return;
      }
      if (
        this.#lifecyclePhase !== "active" ||
        (event.epoch !== undefined && event.epoch < this.#epoch) ||
        event.fence.runnerId !== this.#runnerId ||
        event.fence.module !== "browser" ||
        this.#retiredConnections.has(connectionKey(event.fence)) ||
        event.leaseDeadline <= this.#clock.now()
      )
        return;
      const previousEpoch = this.#epoch;
      if (event.epoch !== undefined && event.epoch > this.#epoch) this.#epoch = event.epoch;
      if (this.#connection && sameRunnerAuxiliaryFence(this.#connection.fence, event.fence)) {
        this.#connection.deadline = event.leaseDeadline;
      } else {
        if (this.#connection) {
          this.#retireConnection();
          await this.#invalidate("connection-replaced", {
            nativeFenced: event.epoch !== undefined && event.epoch > previousEpoch,
          });
        }
        if (this.#disposed || this.#lifecyclePhase !== "active") return;
        this.#capabilityHighWater = 0;
        this.#connection = { fence: { ...event.fence }, deadline: event.leaseDeadline };
      }
      this.#armLease();
      await this.#inventory();
      return;
    }
    if (event.type === "relayCommand") {
      await this.#relay(event.message, event.authorityHandle);
      return;
    }
    const isTabMetadataEvent =
      event.type === "tabChanged" ||
      event.type === "documentChanged" ||
      event.type === "geometry" ||
      event.type === "navigationCommitted" ||
      event.type === "navigationFailed";
    if (event.epoch > this.#epoch) return;
    // Older-epoch tab metadata snapshots are strictly gated by generation and revision below so a
    // lifecycle epoch fence does not strand `loading: true` on return from an app switch.
    if (event.epoch < this.#epoch && !isTabMetadataEvent) return;
    if (event.type === "memoryPressure") {
      for (const tab of this.#tabs.values()) if (tab.state === "retained") await this.#discard(tab);
      if (event.level === "critical" && this.#covered) {
        const covered = this.#tabs.get(this.#covered.tabId);
        if (covered) await this.#discard(covered);
      }
      for (const session of this.#sessions.values()) await this.#publish(session);
      return;
    }
    if (event.type === "cdpEvent") {
      if (this.#lifecyclePhase !== "active") return;
      for (const pending of this.#cdp.values())
        void pending
          .then((cdp) => cdp.nativeEvent(event.pipeHandle, event.method, event.params))
          .catch(() => undefined);
      return;
    }
    if (event.type === "agentEvent") {
      if (this.#lifecyclePhase !== "active") return;
      const attachment = this.#attachments.get(event.attachmentId);
      const id =
        event.event.type === "surface.changed"
          ? event.event.binding.surfaceId
          : event.event.surfaceId;
      if (
        attachment &&
        (attachment.channel.session.tabs.has(id) || attachment.channel.session.closed.has(id))
      )
        await this.#send(attachment.channel, {
          type: "agent.event",
          attachmentId: event.attachmentId,
          event: event.event,
        });
      return;
    }
    const session = this.#sessions.get(event.sessionId);
    if (!session || session.closed.has(event.tabId)) return;
    if (event.type === "popup") {
      const opener = session.tabs.get(event.openerId);
      if (session.tabs.has(event.tabId) || this.#tabs.has(event.tabId)) return;
      if (!opener || session.closing || event.metadata.generation !== event.generation) {
        await this.#native.destroyTab(event);
        return;
      }
      const person = event.isPersonOwned === true;
      const tab = this.#newTab(
        session,
        event.tabId,
        event.metadata,
        opener.id,
        undefined,
        person || opener.deviceOwned,
      );
      if (person) {
        const popup = {
          openerTabId: opener.id,
          tabId: tab.id,
          url: event.metadata.pendingUrl ?? event.metadata.url,
        };
        this.#local.popupOpened(popup);
      }
      if (event.metadata.residency !== "retained")
        await this.#native.suspendTab({ ...this.#ref(tab), state: "retained" });
      await this.#publish(session);
      if (event.consumerToken && session.remote?.popupFollowVersion === 1)
        await this.#broadcast(session, {
          type: "browser.popup.opened",
          surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
          consumerToken: event.consumerToken,
        });
      return;
    }
    const tab = session.tabs.get(event.tabId);
    if (!tab) {
      // The first WebKit callbacks can beat the Expo allocation promise.
      const opening = this.#opening.get(event.tabId);
      if (opening?.session !== session) return;
      if (event.type === "closed") this.#markSessionClosed(session, event.tabId);
      if (
        "metadata" in event &&
        event.generation === event.metadata.generation &&
        (!opening.latest || event.metadata.revision > opening.latest.revision)
      ) {
        const incoming = navigationMetadata(event);
        opening.latest =
          incoming.history === undefined && opening.latest?.history !== undefined
            ? { ...incoming, history: opening.latest.history }
            : incoming;
      }
      return;
    }
    if (tab.state === "closed" || event.generation !== tab.metadata.generation) return;
    if (event.type === "download") {
      // Android presents its own Share dialog. Keep the iOS files on the page that received them.
      if (this.#identity?.platform !== "ios" || event.state === "receiving") return;
      const { downloadId, name, state } = event;
      (tab.downloads ??= []).push({ downloadId, name, state });
      this.#publishTab(tab);
      return;
    }
    if (event.type === "closed") {
      const closes = tab.deviceOwned && !this.#local.keepsTab(BrowserSurfaceIdSchema.parse(tab.id));
      await this.#closeTab(session, tab, true, closes);
      return;
    }
    if (
      event.type === "tabChanged" ||
      event.type === "documentChanged" ||
      event.type === "geometry" ||
      event.type === "navigationCommitted" ||
      event.type === "navigationFailed"
    ) {
      if (
        event.epoch < this.#epoch &&
        event.metadata.revision <= tab.metadata.revision &&
        event.metadata.geometryRevision <= tab.metadata.geometryRevision
      )
        return;
      if (!this.#acceptMetadata(tab, navigationMetadata(event))) return;
      if (
        event.type === "navigationCommitted" &&
        session.identity.kind === "profile-local" &&
        !this.#profileErased(session.identity.binding) &&
        this.#pendingProfileCommit.delete(session.identity.binding.bindingId)
      ) {
        const { binding } = session.identity;
        if (this.#profiles.get(binding.bindingId)?.phase !== "ready") {
          this.#profiles.set(binding.bindingId, { phase: "ready", binding });
          this.#syncReadyProfiles();
        }
      }
      if (
        tab.deviceOwned &&
        (event.type === "navigationCommitted" || event.type === "navigationFailed")
      )
        this.#local.scheduleSync();
      this.#publishTab(tab);
      await this.#publish(session);
      if (
        event.epoch === this.#epoch &&
        event.type === "navigationCommitted" &&
        !tab.metadata.navigationFailed &&
        event.metadata.documentId &&
        event.metadata.documentId === tab.metadata.documentId &&
        session.remote?.navigationAttributionVersion === 1
      )
        await this.#broadcast(session, {
          type: "navigation.committed",
          navigationId: event.navigationId,
          surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
          documentId: event.metadata.documentId,
          url: event.metadata.url,
        });
      return;
    }
    if ("documentId" in event && event.documentId !== tab.metadata.documentId) return;
    if (event.type === "dialog") {
      if (event.dialog && this.#dialogAnswers.get(tab)?.get(event.dialog.id) === "answered") return;
      if (!event.dialog && tab.dialog?.id !== event.dialogId) return;
      tab.dialog = event.dialog;
      tab.dialogDefault = (event.dialog && event.defaultText) || "";
      this.#publishTab(tab);
      this.#dialogEvents(tab);
      await this.#broadcast(session, {
        type: "browser.dialog.changed",
        surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
        dialog: tab.dialog,
      });
    } else if (event.type === "activity" || event.type === "editing") {
      const channel = this.#channels.get(event.channelId);
      if (channel?.session !== session || !isLive(tab)) return;
      if (event.type === "activity") {
        if (
          event.report.surfaceId !== tab.id ||
          event.report.geometryRevision !== tab.metadata.geometryRevision
        )
          return;
        await this.#send(channel, event.report);
      } else {
        tab.editingContextId = event.context.contextId;
        await this.#send(channel, {
          type: "browser.editing",
          surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
          geometryRevision: tab.metadata.geometryRevision,
          context: event.context,
        });
      }
    } else if (event.type === "serverMessage") {
      const channel = this.#channels.get(event.channelId);
      if (channel?.session === session && isLive(tab)) {
        if (event.message.type === "browser.editing")
          tab.editingContextId = event.message.context.contextId;
        await this.#send(channel, event.message);
      }
    }
  }

  async #relay(unparsed: PhoneRelayCommand, authorityHandle?: string): Promise<void> {
    const message = (
      unparsed.type === "browser.attach"
        ? sanitizedAttachSchema.parse(unparsed)
        : HostToBrowserRelayMessageSchema.parse(unparsed)
    ) as PhoneRelayCommand;
    const connection = this.#connection;
    if (!connection || !sameRunnerAuxiliaryFence(connection.fence, message)) return;
    const epoch = this.#epoch;
    try {
      if (this.#lifecyclePhase !== "active" || connection.deadline <= this.#clock.now())
        throw new PhoneBrowserError("forbidden", "The browser connection expired.");
      if (message.type === "browser.health.request") {
        await this.#sendRelay({
          ...connection.fence,
          requestId: message.requestId,
          type: "browser.health",
          browserRuntime: {
            checkedAt: new Date(this.#clock.now()).toISOString(),
            detail: null,
            runtimeId: this.#identity?.runtimeId ?? "unavailable",
            sessionId: null,
            state: this.descriptor && this.#capability ? "ready" : "unavailable",
          },
        });
      } else if (message.type === "browser.standard-cdp.reconcile") {
        // Only sent to a runtime that advertises lease recovery, which a phone does not.
        throw new PhoneBrowserError(
          "unsupported-operation",
          "The phone does not offer this ability.",
        );
      } else if (message.type === "capability.grant") {
        const lease = message.lease;
        if (
          !this.descriptor ||
          lease.runtimeId !== this.#identity?.runtimeId ||
          Date.parse(lease.expiresAt) <= this.#clock.now() ||
          lease.capabilityGeneration < this.#capabilityHighWater
        )
          throw new PhoneBrowserError("forbidden", "The capability grant is stale.");
        if (!this.#sameCapability(lease, this.#capability)) {
          if (lease.capabilityGeneration <= this.#capabilityHighWater)
            throw new PhoneBrowserError("forbidden", "The capability grant is retired.");
          if (
            this.#capability?.runtimeId === lease.runtimeId &&
            Date.parse(this.#capability.expiresAt) > this.#clock.now()
          ) {
            for (const channel of this.#channels.values())
              channel.capability = capabilityReference(lease);
          } else if (this.#capability) await this.#invalidate("capability-replaced");
        }
        this.#capability = lease;
        this.#capabilityHighWater = lease.capabilityGeneration;
        this.#armLease();
        await this.#sendRelay({
          ...connection.fence,
          requestId: message.requestId,
          type: "capability.accepted",
          capability: capabilityReference(lease),
        });
      } else {
        this.#assertCapability(message.capability);
        if (message.type === "capability.revoke") {
          await this.#invalidate("capability-revoked");
          await this.#sendRelay({
            ...connection.fence,
            requestId: message.requestId,
            type: "capability.revoked",
            capability: message.capability,
          });
        } else if (message.type === "browser.attach") {
          await this.#attach(message);
        } else if (message.type === "browser.profile.delete") {
          this.#assertBinding(message.binding);
          await this.#revokeProfile(message.binding.bindingId);
          const state = await this.#bounded(epoch, () =>
            this.#native.eraseProfile({
              epoch,
              binding: message.binding,
              deletionId: message.deletionId,
            }),
          );
          this.#pendingProfileCommit.delete(message.binding.bindingId);
          this.#profiles.set(message.binding.bindingId, {
            phase: "deleted",
            binding: message.binding,
            deletionId: message.deletionId,
            erasure: state,
          });
          this.#syncReadyProfiles();
          this.#inventoryConnection = null;
          await this.#sendRelay({ ...message, type: "browser.profile.delete.result", state });
          await this.#inventory();
        } else if (message.type === "browser.close") {
          const channel = this.#requireChannel(message.channelId);
          await this.#closeChannel(channel);
          await this.#sendRelay({
            ...message,
            type: "browser.closed",
            code: 1000,
            reason: "Host closed the browser relay.",
          });
        } else {
          const channel = this.#requireChannel(message.channelId);
          const clientMessage = BrowserClientMessageSchema.parse(message.message);
          try {
            await this.#client(channel, clientMessage, authorityHandle);
          } catch (error) {
            // P1 (M1): a clipboard operation that throws (other than the two session-wide
            // capability/suspension errors) settles by a clipboard.result naming its operationId.
            if (
              !(
                error instanceof PhoneBrowserError &&
                (error.code === "unsupported-operation" || error.code === "target-suspended")
              ) &&
              (clientMessage.type === "clipboard.copy" ||
                clientMessage.type === "clipboard.cut" ||
                clientMessage.type === "clipboard.paste-data")
            ) {
              this.#clipboard.delete(`${channel.id}:${clientMessage.operationId}`);
              await this.#send(channel, {
                type: "clipboard.result",
                surfaceId: clientMessage.surfaceId,
                operationId: clientMessage.operationId,
                outcome:
                  error instanceof PhoneBrowserError && error.code === "too-large"
                    ? "too-large"
                    : "refused",
                ...(clientMessage.consumerToken
                  ? { consumerToken: clientMessage.consumerToken }
                  : {}),
              });
              return;
            }
            throw error;
          }
        }
      }
    } catch (error) {
      if (this.#connection !== connection || this.#lifecyclePhase !== "active") return;
      if (message.type === "browser.client-message") {
        const channel = this.#channels.get(message.channelId);
        if (channel) {
          const raw = message.message;
          const operationId =
            raw && typeof raw === "object"
              ? "operationId" in raw && typeof raw.operationId === "string"
                ? raw.operationId
                : "part" in raw &&
                    raw.part &&
                    typeof raw.part === "object" &&
                    "operationId" in raw.part &&
                    typeof raw.part.operationId === "string"
                  ? raw.part.operationId
                  : undefined
              : undefined;
          await this.#send(channel, {
            type: "browser.error",
            error: protocolError(error),
            ...(operationId ? { operationId } : {}),
          });
        }
      } else if ("requestId" in message) {
        await this.#sendRelay({
          ...connection.fence,
          type: "browser.command-error",
          requestId: message.requestId,
          channelId: "channelId" in message ? message.channelId : null,
          error: protocolError(error),
        });
      }
    }
  }

  async #verified(handle: string, epoch: number) {
    const verified = await this.#bounded(epoch, () =>
      this.#native.verifyAttach({ epoch, attachHandle: handle }),
    );
    const claims = BrowserAttachTicketClaimsSchema.parse(verified.claims);
    const now = this.#clock.now();
    validateAttachTicketClaims(claims, this.#identity!.runtimeId, now);
    if (Date.parse(claims.operationExpiresAt) <= now)
      throw new PhoneBrowserError("timeout", "The browser operation expired.");
    if (claims.editingVersion || claims.clipboard !== undefined || claims.passkeys)
      throw new PhoneBrowserError(
        "unsupported-operation",
        "The phone does not offer this ability.",
      );
    const replayTransition = transitionReplayLedger(
      verified.replayState,
      claims.nonce,
      Date.parse(claims.expiresAt),
      now,
      verified.maxReplayEntries,
    );
    const permit = await this.#bounded(epoch, () =>
      this.#native.commitAttach({
        epoch,
        attachHandle: handle,
        claimsDigest: verified.claimsDigest,
        replayTransition,
      }),
    );
    return { claims, permit };
  }

  async #attach(message: Extract<PhoneRelayCommand, { type: "browser.attach" }>): Promise<void> {
    const epoch = this.#epoch;
    if (this.#channels.has(message.channelId))
      throw new PhoneBrowserError("forbidden", "The channel already exists.");
    const { claims, permit } = await this.#verified(message.attachHandle, epoch);
    if (claims.identity.kind === "profile-local") this.#assertBinding(claims.identity.binding);
    this.#assertProfileAvailable(claims);
    let session = this.#sessions.get(claims.sessionId);
    const starting = this.#sessionStarts.get(claims.sessionId);
    if (starting) session = await starting;
    this.#assertEpoch(epoch);
    this.#assertProfileAvailable(claims);
    if (
      session &&
      (session.remote?.subject !== claims.subject ||
        session.identity.kind !== claims.identity.kind ||
        (session.identity.kind === "profile-local" &&
          claims.identity.kind === "profile-local" &&
          !sameBinding(session.identity.binding, claims.identity.binding)))
    )
      throw new PhoneBrowserError("forbidden", "The session binding changed.");
    if (session?.localGuest && !ownerGuestViewer(claims, session.localGuest, session.initialId))
      throw new PhoneBrowserError("forbidden", "This Guest tab belongs to its phone owner.");
    if (session?.closing)
      throw new PhoneBrowserError("target-closed", "The browser session is closing.");
    // A reconnect consumes a fresh ticket for the existing session. Its original navigation
    // already has an outcome, so rebinding the channel never submits it again.
    if (claims.reattach) {
      if (!session) throw new PhoneBrowserError("target-closed", "The browser session has ended.");
      if (
        (claims.initialSurfaceId !== undefined && claims.initialSurfaceId !== session.initialId) ||
        (claims.initialNavigation &&
          JSON.stringify(claims.initialNavigation) !==
            JSON.stringify(session.remote?.initialNavigation))
      )
        throw new PhoneBrowserError("forbidden", "The session's initial opening changed.");
    } else if (claims.initialNavigation) {
      const key = JSON.stringify([claims.subject, claims.initialNavigation.operationKey]);
      const fingerprint = JSON.stringify({
        sessionId: claims.sessionId,
        identity: claims.identity.kind === "profile-local" ? claims.identity.binding : "fresh",
        navigation: claims.initialNavigation,
      });
      const previous = this.#initialOperations.get(key);
      if (
        (previous !== undefined && (previous !== fingerprint || !session)) ||
        (session &&
          (JSON.stringify(session.remote?.initialNavigation) !==
            JSON.stringify(claims.initialNavigation) ||
            (claims.initialSurfaceId !== undefined &&
              claims.initialSurfaceId !== session.initialId)))
      )
        throw new PhoneBrowserError("forbidden", "The initial opening already has an outcome.");
      if (session && !session.tabs.has(session.initialId))
        throw new PhoneBrowserError("target-closed", "The initial tab has closed.");
      if (!previous && this.#initialOperations.size >= 1000)
        throw new PhoneBrowserError("too-large", "The initial opening budget is exhausted.");
      this.#initialOperations.set(key, fingerprint);
    }
    if (!session) {
      const pending = this.#startSession(claims, permit, epoch);
      this.#sessionStarts.set(claims.sessionId, pending);
      try {
        session = await pending;
      } finally {
        if (this.#sessionStarts.get(claims.sessionId) === pending)
          this.#sessionStarts.delete(claims.sessionId);
      }
    }
    this.#assertEpoch(epoch);
    this.#assertProfileAvailable(claims);
    session.allocationPermit = permit;
    const channel: PhoneChannel = {
      id: message.channelId,
      capability: message.capability,
      session,
      epoch,
      claims,
      stream: new PhoneTabStream(session, this.#uuid()),
      subscriptions: new Set(),
      media: new Set(),
      held: [],
    };
    this.#channels.set(channel.id, channel);
    session.channels.add(channel.id);
    if (isPersonUsable(claims)) session.personOwned = true;
    const first = session.activeId ? session.tabs.get(session.activeId) : undefined;
    await this.#sendRelay({
      ...this.#connection!.fence,
      type: "browser.attached",
      requestId: message.requestId,
      capability: message.capability,
      channelId: message.channelId,
      ...(claims.initialNavigation && first
        ? {
            initialPage: {
              operationKey: claims.initialNavigation.operationKey,
              surfaceId: BrowserSurfaceIdSchema.parse(session.initialId),
              navigation: claims.initialNavigation.url ? "submitted" : "blank",
            },
          }
        : {}),
    });
    await this.#send(channel, {
      type: "browser.snapshot",
      sessionId: claims.sessionId,
      access: claims.access,
      state: "ready",
      dialog: first?.dialog ?? null,
      targetedStreamingVersion: 1,
      ...(claims.navigationAttributionVersion ? { navigationAttributionVersion: 1 } : {}),
      ...(claims.basicInput ? { basicInput: 1 } : {}),
      ...(claims.surfaceState ? { surfaceState: 1 } : {}),
    });
    const held = channel.held;
    channel.held = null;
    await this.#publish(session);
    for (const message of held ?? []) await this.#send(channel, message, true);
    await this.#inventory();
  }

  async #startSession(
    claims: BrowserAttachTicketClaims,
    permit: string,
    epoch: number,
  ): Promise<PhoneSession> {
    const identity = claims.identity;
    if (identity.kind === "profile-local") this.#assertBinding(identity.binding);
    const initial = claims.initialSurfaceId && this.#tabs.get(claims.initialSurfaceId);
    const previous = initial ? this.#sessions.get(initial.sessionId) : undefined;
    const localGuest = previous?.localGuest;
    if (
      localGuest &&
      (!initial || !initial.deviceOwned || !ownerGuestViewer(claims, localGuest, initial.id))
    )
      throw new PhoneBrowserError("forbidden", "This Guest tab belongs to its phone owner.");
    const storeHandle =
      identity.kind === "profile-local"
        ? await this.#bounded(epoch, () =>
            this.#native.ensureProfile({
              epoch,
              binding: identity.binding,
              initialized: identity.initialized,
              allocationPermit: permit,
            }),
          )
        : null;
    const session = createPhoneSession({
      id: claims.sessionId,
      ...(localGuest ? { localGuest } : {}),
      identity,
      remote: claims,
      personOwned: isPersonUsable(claims),
      guestContextId: localGuest
        ? previous.guestContextId
        : identity.kind === "fresh"
          ? claims.sessionId
          : null,
      initialId: claims.initialSurfaceId ?? `bsf_${this.#uuid()}`,
      storeHandle,
      allocationPermit: permit,
    });
    this.#assertProfileAvailable(claims);
    const deadline = Math.min(
      this.#clock.now() + claims.remainingBudgetMs,
      Date.parse(claims.operationExpiresAt),
    );
    this.#assertEpoch(epoch);
    this.#sessions.set(claims.sessionId, session);
    try {
      await this.#bounded(
        epoch,
        () =>
          this.#createTab(
            session,
            session.initialId,
            claims.initialNavigation?.url ?? "about:blank",
            claims.viewport,
            claims.initialNavigation?.navigationId,
          ),
        Math.max(0, deadline - this.#clock.now()),
      );
    } catch (error) {
      if (!session.tabs.size && this.#sessions.get(claims.sessionId) === session)
        this.#sessions.delete(claims.sessionId);
      throw error;
    }
    if (identity.kind === "profile-local" && !this.#profileErased(identity.binding)) {
      if (!identity.initialized) this.#pendingProfileCommit.add(identity.binding.bindingId);
      this.#profiles.set(identity.binding.bindingId, { phase: "ready", binding: identity.binding });
      this.#syncReadyProfiles();
    }
    return session;
  }

  async #client(
    channel: PhoneChannel,
    message: BrowserClientMessage,
    authorityHandle?: string,
  ): Promise<void> {
    const session = channel.session;
    if (message.type === "home.addresses") {
      // What answers on the phone's own loopback is no page of the Home's.
      this.#homeAddresses = new ThisHomeAddressSet({ ...message.homeAddresses, loopbackPorts: [] });
      for (const cdp of this.#cdp.values())
        void cdp.then((held) => held.setHomeAddresses(this.#homeAddresses)).catch(() => undefined);
      return;
    }
    if (message.type === "tabs.resync") {
      channel.stream.publisher.reset();
      await this.#publishChannel(channel);
      return;
    }
    if (message.type === "session.saved") {
      if (session.identity.kind !== "profile-local") return;
      let saved = this.#savedStreams.get(channel);
      if (!saved) {
        saved = { receiver: new KeyedStreamReceiver(), adopted: new Set() };
        this.#savedStreams.set(channel, saved);
      }
      const { receiver, adopted } = saved;
      const result = receiver.apply(message.stream);
      if (message.stream.op === "rows" && receiver.state === "assembling")
        for (const row of message.stream.rows) {
          const held = this.#tabs.get(row.id);
          if (held && held.state !== "closed" && held.sessionId !== session.id) {
            await this.#createTab(session, row.id, held.metadata.url, session.remote?.viewport);
            adopted.add(row.id);
          }
        }
      if (result === "applied") {
        for (const id of adopted) {
          const tab = session.tabs.get(id);
          if (tab && !tab.deviceOwned && !receiver.rows.has(id)) await this.#closeTab(session, tab);
        }
        adopted.clear();
        for (const retired of this.#sessions.values()) {
          if (
            !retired.remote ||
            retired === session ||
            retired.channels.size ||
            retired.identity.kind !== "profile-local" ||
            !sameBinding(retired.identity.binding, session.identity.binding)
          )
            continue;
          for (const tab of retired.tabs.values())
            if (!tab.deviceOwned && !receiver.rows.has(tab.id)) await this.#closeTab(retired, tab);
        }
      }
      await this.#publish(session);
      return;
    }

    if (session.closing)
      throw new PhoneBrowserError("target-closed", "The browser session is closing.");
    if (message.type === "session.state") return;
    if (
      session.localGuest &&
      (message.type === "agent.attach" ||
        message.type === "agent.action" ||
        (message.type === "cdp.command" && message.actorToken))
    )
      throw new PhoneBrowserError("forbidden", "A local Guest viewer cannot attach an agent.");
    if (message.type === "agent.attach") {
      if (
        message.sessionId !== session.id ||
        (message.backend === "actions"
          ? !this.descriptor?.agentActions
          : !this.descriptor?.cdpBoundary)
      )
        throw new PhoneBrowserError("unsupported-operation", "The agent backend is unavailable.");
      const previous = this.#attachments.get(message.attachmentId);
      if (previous && (previous.channel !== channel || previous.actorToken !== message.actorToken))
        throw new PhoneBrowserError("forbidden", "The attachment was already bound.");
      this.#attachments.set(message.attachmentId, {
        channel,
        actorToken: message.actorToken,
        backend: message.backend,
      });
      await this.#bounded(channel.epoch, () =>
        this.#native.attachAgent({
          epoch: channel.epoch,
          channelId: channel.id,
          sessionId: message.sessionId,
          attachmentId: message.attachmentId,
          actorToken: message.actorToken,
          backend: message.backend,
        }),
      );
      return;
    }
    if (message.type === "agent.detach") {
      const attachment = this.#attachments.get(message.attachmentId);
      if (attachment?.channel !== channel || message.sessionId !== session.id) return;
      this.#attachments.delete(message.attachmentId);
      const key = `${channel.id}:${message.attachmentId}`;
      const cdp = this.#cdp.get(key);
      if (cdp) {
        this.#cdp.delete(key);
        await cdp.then((session) => session.close()).catch(() => undefined);
      }
      await this.#native.detachAgent({ epoch: channel.epoch, attachmentId: message.attachmentId });
      await this.#releaseCovered({ channel, attachmentId: message.attachmentId });
      return;
    }
    if (message.type === "agent.action") {
      const key = `${message.attachmentId}:${message.requestId}`;
      if (this.#actionRequests.has(key)) return;
      if (this.#actionRequests.size >= 4096)
        throw new PhoneBrowserError("too-large", "The attachment request budget is exhausted.");
      const operation = this.#action(channel, message);
      this.#actionRequests.set(key, operation);
      await operation;
      return;
    }
    if (message.type === "cdp.command") {
      await this.#command(channel, message, authorityHandle);
      return;
    }
    if (message.type === "media.stop") {
      for (const held of this.#channels.values()) held.media.delete(message.stream);
      await this.#native.stopMedia({ epoch: channel.epoch, stream: message.stream });
      return;
    }
    const id = "surfaceId" in message ? message.surfaceId : undefined;
    const clipboard =
      message.type === "clipboard.part"
        ? this.#clipboard.get(`${channel.id}:${message.part.operationId}`)
        : undefined;
    if (
      message.type === "clipboard.part" &&
      (!clipboard || clipboard.documentId !== clipboard.tab.metadata.documentId)
    )
      throw new PhoneBrowserError(
        "stale-document",
        "The clipboard operation is no longer bound to this document.",
      );
    const tab = clipboard?.tab ?? this.#requireTab(session, id ?? session.activeId);
    if (message.type === "stream.subscribe" || message.type === "stream.unsubscribe") {
      if (message.type === "stream.subscribe") channel.subscriptions.add(tab.id);
      else if (channel.subscriptions.delete(tab.id)) await this.#releaseCovered(undefined, tab.id);
      return;
    }
    if (message.type === "media.start") {
      // The Host's own command: native pictures the live tab on its media uplink.
      this.#assertLive(tab);
      await this.#native.startMedia({
        ...this.#ref(tab),
        channelId: channel.id,
        stream: message.stream,
        maxLongSide: message.maxLongSide,
        maxFps: message.maxFps,
        ...(message.minGeneration !== undefined ? { minGeneration: message.minGeneration } : {}),
      });
      for (const held of this.#channels.values()) held.media.delete(message.stream);
      channel.media.add(message.stream);
      return;
    }
    if (message.type === "surface.close")
      throw new PhoneBrowserError("unsupported-operation", "Close tabs through the Host.");
    if (message.type === "surface.activate") {
      this.#assertLive(tab);
      session.activeId = tab.id;
      await this.#publish(session);
      return;
    }
    if (message.type === "surface.open") {
      if (channel.claims.access !== "read-write")
        throw new PhoneBrowserError("forbidden", "Control access is required.");
      await this.#createTab(session, `bsf_${this.#uuid()}`, message.url ?? "about:blank");
      await this.#publish(session);
      return;
    }
    if (channel.claims.access !== "read-write")
      throw new PhoneBrowserError("forbidden", "Control access is required.");
    this.#assertLive(tab);
    this.#admitInput(tab, message);
    if (message.type === "dialog.respond") {
      await this.#dialog(tab, message.dialogId, message.accept, message.promptText, channel.id);
      return;
    }
    if (message.type === "cursor.reset") {
      await this.#native.applyViewerInput({ ...this.#ref(tab), channelId: channel.id, message });
      return;
    }
    if (message.type.startsWith("navigation.")) {
      const navigation = message as Extract<BrowserClientMessage, { type: `navigation.${string}` }>;
      await this.#tabOperation(tab, () =>
        this.#native.navigate({
          ...this.#ref(tab),
          channelId: channel.id,
          kind: navigation.type.slice(11) as Parameters<
            PhoneBrowserNativePort["navigate"]
          >[0]["kind"],
          ...(navigation.type === "navigation.goToHistory"
            ? { historyIndex: navigation.index }
            : {}),
          ...("url" in navigation ? { url: phoneNavigationUrl(navigation.url) } : {}),
          ...("ignoreCache" in navigation && navigation.ignoreCache !== undefined
            ? { ignoreCache: navigation.ignoreCache }
            : {}),
          ...("navigationId" in navigation && navigation.navigationId
            ? { navigationId: navigation.navigationId }
            : {}),
        }),
      );
      return;
    }
    if (message.type === "viewport.set" || message.type === "viewport.follow") {
      await this.#tabOperation(tab, async () => {
        const metadata = await this.#native.resizeTab({
          ...this.#ref(tab),
          width: message.width,
          height: message.height,
        });
        this.#acceptMetadata(tab, metadata);
        this.#publishTab(tab);
      });
      return;
    }
    if (message.type.startsWith("input.") || message.type.startsWith("clipboard.")) {
      // Key/plain-clipboard packets intentionally omit sender document IDs; native responder/frame fencing guards them.
      if (!channel.claims.basicInput || !browserBasicInputAllows(message))
        throw new PhoneBrowserError(
          "unsupported-operation",
          "Only basic phone input is available.",
        );
      const clipboardKey =
        message.type === "clipboard.paste-data" ? `${channel.id}:${message.operationId}` : null;
      if (clipboardKey) {
        if (this.#clipboard.size >= 32)
          throw new PhoneBrowserError("too-large", "Too many clipboard operations are pending.");
        this.#clipboard.set(clipboardKey, {
          tab,
          documentId: tab.metadata.documentId,
        });
      }
      try {
        // Pass the sender's geometry through the lane. Native compares it with the actual view.
        const reference = this.#ref(tab);
        const geometryRevision =
          "geometryRevision" in message
            ? (message.geometryRevision ?? reference.geometryRevision)
            : reference.geometryRevision;
        await this.#tabOperation(tab, () =>
          this.#native.applyViewerInput({
            ...reference,
            geometryRevision,
            channelId: channel.id,
            message,
          }),
        );
      } catch (error) {
        if (clipboardKey) this.#clipboard.delete(clipboardKey);
        if (message.type === "clipboard.part") {
          this.#clipboard.delete(`${channel.id}:${message.part.operationId}`);
          if (!(
            error instanceof PhoneBrowserError &&
            (error.code === "unsupported-operation" || error.code === "target-suspended")
          )) {
            await this.#send(channel, {
              type: "clipboard.result",
              surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
              operationId: message.part.operationId,
              outcome:
                error instanceof PhoneBrowserError && error.code === "too-large"
                  ? "too-large"
                  : "refused",
            });
            return;
          }
        }
        throw error;
      }
      return;
    }
    throw new PhoneBrowserError("unsupported-operation", "The phone does not offer this ability.");
  }

  async #command(
    channel: PhoneChannel,
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
    authorityHandle?: string,
  ): Promise<void> {
    try {
      const session = channel.session;
      const { method, parameters } = message.command;
      let result: Record<string, unknown>;
      if (
        Object.values(browserHostMethods).includes(method as typeof browserHostMethods.openTab) &&
        !(
          message.actorToken &&
          (method === browserHostMethods.listTabs || method === browserHostMethods.resumeTab)
        )
      ) {
        if (message.actorToken)
          throw new PhoneBrowserError("forbidden", "This is a Host-only operation.");
        if (method === browserHostMethods.openTab) {
          const parsed = openParametersSchema.parse(parameters);
          if (parsed.surfaceId && session.remote?.tabRestoreVersion !== 1)
            throw new PhoneBrowserError("forbidden", "Tab restore was not negotiated.");
          let allocationPermit = session.allocationPermit;
          if (authorityHandle) {
            const { claims, permit } = await this.#verified(authorityHandle, channel.epoch);
            allocationPermit = permit;
            if (
              claims.sessionId !== session.id ||
              claims.initialNavigation?.operationKey !== parsed.idempotencyKey ||
              claims.initialNavigation.url !== parsed.url
            )
              throw new PhoneBrowserError("forbidden", "Opening authority does not match.");
          }
          const fingerprint = JSON.stringify({
            url: parsed.url,
            viewport: parsed.viewport,
            surfaceId: parsed.surfaceId,
          });
          const previous = session.opened.get(parsed.idempotencyKey);
          if (previous && previous.fingerprint !== fingerprint)
            throw new PhoneBrowserError("forbidden", "The idempotency key was already used.");
          if (!previous && session.opened.size >= 1000)
            throw new PhoneBrowserError("too-large", "The session's opening budget is exhausted.");
          const outcome =
            previous?.outcome ??
            this.#createTab(
              session,
              parsed.surfaceId ?? `bsf_${this.#uuid()}`,
              parsed.url ?? "about:blank",
              parsed.viewport,
              message.navigationId,
              allocationPermit,
            ).then((tab) => tab.id);
          if (!previous) session.opened.set(parsed.idempotencyKey, { fingerprint, outcome });
          result = { tabId: await outcome };
          await this.#publish(session);
        } else if (method === browserHostMethods.resumeTab) {
          if (session.remote?.surfaceState !== 1)
            throw new PhoneBrowserError(
              "unsupported-operation",
              "This browser cannot open a sleeping tab.",
            );
          const { surfaceId } = BrowserResumeTabParametersSchema.parse(parameters);
          const tab = this.#requireTab(session, surfaceId);
          // Its page loads again if native had let it go. On iPhone what an agent does there waits for it.
          const reloaded = tab.state === "discarded";
          if (!this.#local.hasIntent(surfaceId)) await this.#claimCovered(tab, null, channel);
          result = { reloaded };
          await this.#publish(session);
        } else if (method === browserHostMethods.closeTab) {
          const parsed = closeParametersSchema.parse(parameters);
          const durable = parsed.durable && session.remote?.tabRestoreVersion === 1;
          if (!durable && parsed.inventoryRevision !== session.revision)
            throw new PhoneBrowserError("stale-document", "The browser inventory changed.");
          const tab = session.tabs.get(parsed.surfaceId);
          if (tab) await this.#closeTab(session, tab);
          else if (!durable) throw new PhoneBrowserError("target-closed", "The tab is closed.");
          else this.#markSessionClosed(session, parsed.surfaceId);
          result = { outcome: session.tabs.size ? "tab-closed" : "session-closed" };
          await this.#publish(session);
        } else if (method === browserHostMethods.tabPreview) {
          const parsed = z
            .strictObject({
              surfaceId: BrowserSurfaceIdSchema,
              documentId: z.string().min(1),
            })
            .parse(parameters);
          result = {
            data: await this.#captureHostTabPreview(session, parsed.surfaceId, parsed.documentId),
          };
        } else {
          const tab = this.#requireTab(session, parameters?.surfaceId);
          if (tab.metadata.navigationFailed)
            throw new PhoneBrowserError("not-actionable", "The page navigation failed.");
          result = BrowserContextCandidateSchema.parse({
            sessionId: session.id,
            tabId: tab.id,
            documentId: tab.metadata.documentId,
            title: tab.metadata.title.slice(0, 256),
            url: tab.metadata.url.length <= 2048 ? tab.metadata.url : "",
          });
        }
      } else {
        if (!message.actorToken || !this.descriptor?.cdpBoundary)
          throw new PhoneBrowserError("unsupported-operation", "CDP is unavailable.");
        if (!message.attachmentId)
          throw new PhoneBrowserError("forbidden", "The exact agent attachment is required.");
        const cdp = await this.#cdpSession(channel, message.actorToken, message.attachmentId);
        const command = {
          method: message.command.method,
          ...(message.command.parameters ? { parameters: message.command.parameters } : {}),
          ...(message.command.sessionId ? { sessionId: message.command.sessionId } : {}),
        };
        if (
          await this.#bounded(channel.epoch, () =>
            cdp.capture(command, channel.id, message.requestId),
          )
        )
          return;
        const value = await this.#bounded(channel.epoch, () =>
          cdp.send(command, message.requestId),
        );
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new PhoneBrowserError("unsupported-operation", "Invalid CDP result.");
        result = value as Record<string, unknown>;
      }
      await this.#send(channel, { type: "cdp.result", requestId: message.requestId, result });
      if (message.command.method === browserHostMethods.closeTab && !channel.session.tabs.size)
        await this.#endSession(channel.session);
    } catch (error) {
      await this.#send(channel, {
        type: "cdp.error",
        requestId: message.requestId,
        error: protocolError(error),
      });
    }
  }

  /** Host-triggered privacy-checked thumbnail for live saved phone browser tabs (including agent-driven covered tabs). */
  async #captureHostTabPreview(
    session: PhoneSession,
    surfaceId: string,
    documentId: string,
  ): Promise<string | null> {
    if (
      this.#disposed ||
      this.#lifecyclePhase !== "active" ||
      session.closing ||
      session.identity.kind !== "profile-local" ||
      !session.identity.binding.bindingId ||
      this.#profileErased(session.identity.binding) ||
      typeof this.#native.capturePreview !== "function"
    )
      return null;
    const tab = session.tabs.get(surfaceId);
    const eligible = (current: PhoneTab | undefined): current is PhoneTab =>
      !!current &&
      this.#tabs.get(surfaceId) === current &&
      (current.state === "live-visible" || current.state === "live-covered") &&
      !current.dialog &&
      !current.metadata.loading &&
      !current.metadata.pendingUrl &&
      !current.metadata.navigationFailed &&
      !current.metadata.navigationError &&
      current.metadata.documentId === documentId &&
      /^https?:\/\//u.test(current.metadata.url);
    if (!eligible(tab)) return null;
    const { generation, url } = tab.metadata;
    const epoch = this.#epoch;
    try {
      const result = await withTimeout(
        this.#native.capturePreview({
          epoch,
          surfaceId,
          maxWidth: browserTabPreviewLimits.width,
          quality: 75,
          expectedGeneration: generation,
          expectedDocumentId: documentId,
          expectedUrl: url,
        }),
        browserTabPreviewLimits.captureMs,
        { timeoutError: () => new Error("Tab preview timed out.") },
      );
      if (
        !result ||
        "protected" in result ||
        !result.base64 ||
        epoch !== this.#epoch ||
        session.closing ||
        this.#profileErased(session.identity.binding) ||
        !eligible(session.tabs.get(surfaceId)) ||
        tab.metadata.generation !== generation ||
        tab.metadata.url !== url
      )
        return null;
      const padding = result.base64.endsWith("==") ? 2 : result.base64.endsWith("=") ? 1 : 0;
      const decodedBytes = Math.floor((result.base64.length * 3) / 4) - padding;
      if (decodedBytes <= 0 || decodedBytes > browserTabPreviewLimits.maxBytes) return null;
      return result.base64;
    } catch {
      return null;
    }
  }

  async #action(channel: PhoneChannel, message: AgentAction): Promise<void> {
    const deadline = this.#clock.now() + message.request.timeoutMs;
    try {
      const attachment = this.#attachments.get(message.attachmentId);
      if (
        attachment?.channel !== channel ||
        attachment.actorToken !== message.actorToken ||
        attachment.backend !== "actions"
      )
        throw new PhoneBrowserError("forbidden", "The attachment is not authorized.");
      const request = message.request;
      const session = channel.session;
      if (request.sessionId !== session.id)
        throw new PhoneBrowserError("forbidden", "The session changed.");
      const action = request.action;
      if (
        channel.claims.access !== "read-write" &&
        ![
          "session.tabs",
          "page.info",
          "dom.snapshot",
          "dom.query",
          "dom.wait",
          "page.wait",
          "page.capture",
        ].includes(action.type)
      )
        throw new PhoneBrowserError("forbidden", "Control access is required.");
      // A tab the person is on one of Opensteer's own pages with is not there for an agent.
      const closed = () => new PhoneBrowserError("target-closed", "The tab is closed.");
      const own = (tab: PhoneTab) => this.#homeAddresses.isPersons(tab.metadata.url);
      if ("url" in action && this.#homeAddresses.isPersons(action.url)) throw closed();
      let result: BrowserActionResult;
      if (action.type === "session.tabs") {
        const records = function* () {
          for (const tab of session.tabs.values())
            if (!own(tab)) yield { order: tab.order, tab: actionBinding(tab) };
        };
        result = {
          type: "session.tabs",
          ...pageBrowserTabs(records(), action.cursor, (page) => ({
            type: "agent.result",
            attachmentId: message.attachmentId,
            requestId: message.requestId,
            result: { type: "session.tabs", ...page },
          })),
        };
      } else if (action.type === "surface.open") {
        let opened!: PhoneTab;
        await this.#coveredTurn(async () => {
          const owner = { channel, attachmentId: message.attachmentId };
          await this.#vacateCovered(owner, channel);
          opened = await this.#createTab(
            session,
            `bsf_${this.#uuid()}`,
            action.url ?? "about:blank",
            action.viewport,
            undefined,
            `action:${message.requestId}`,
          );
          this.#assertEpoch(channel.epoch);
          if (this.#attachments.get(message.attachmentId)?.channel !== channel)
            throw new PhoneBrowserError("forbidden", "The agent connection ended.");
          this.#covered = { tabId: opened.id, owner };
          await this.#makeLive(opened, "live-covered");
        });
        result = { type: "surface.open", binding: actionBinding(opened) };
      } else {
        const tab = this.#requireTab(session, request.surfaceId);
        if (own(tab)) throw closed();
        if (action.type !== "surface.resume" && action.type !== "surface.close")
          this.#assertLive(tab);
        if (request.documentId && request.documentId !== tab.metadata.documentId)
          throw new PhoneBrowserError("stale-document", "The document changed.");
        if (
          request.geometryRevision !== undefined &&
          request.geometryRevision !== tab.metadata.geometryRevision
        )
          throw new PhoneBrowserError("stale-geometry", "The page geometry changed.");
        if (action.type === "surface.resume" || action.type === "surface.attach") {
          const reloaded = !isLive(tab);
          await this.#claimCovered(tab, { channel, attachmentId: message.attachmentId });
          result =
            action.type === "surface.resume"
              ? { type: action.type, binding: actionBinding(tab), dialog: tab.dialog, reloaded }
              : { type: action.type, binding: actionBinding(tab) };
        } else if (action.type === "surface.close") {
          await this.#closeTab(session, tab);
          result = { type: "surface.close", outcome: "closed" };
        } else {
          if (action.type === "page.info")
            result = {
              type: "page.info",
              binding: actionBinding(tab),
              loading: tab.metadata.loading,
              navigationFailed: tab.metadata.navigationFailed,
              sizedByAgent: false,
              dialog: tab.dialog,
            };
          else if (action.type === "dialog.respond") {
            await this.#dialog(tab, action.dialogId, action.accept, action.promptText, channel.id);
            result = { type: "dialog.respond" };
          } else {
            if (tab.dialog) {
              await this.#send(channel, {
                type: "agent.error",
                attachmentId: message.attachmentId,
                requestId: message.requestId,
                error: {
                  code: "dialog-open",
                  message: "The page has an open dialog.",
                  dialog: tab.dialog,
                },
              });
              return;
            }
            if (
              (action.type === "file.stage" || action.type === "file.choose") &&
              !this.descriptor?.fileStaging
            )
              throw new PhoneBrowserError("unsupported-operation", "File staging is unavailable.");
            const independent =
              action.type === "dom.snapshot" ||
              action.type === "dom.query" ||
              action.type === "dom.wait" ||
              action.type === "page.wait" ||
              action.type === "page.capture";
            const captured = this.#ref(tab);
            const nativeResult = await this.#tabOperation(
              tab,
              () =>
                this.#native.performAction({
                  ...captured,
                  channelId: channel.id,
                  attachmentId: message.attachmentId,
                  actorToken: message.actorToken,
                  requestId: message.requestId,
                  request,
                  deadline,
                }),
              { independent, timeout: request.timeoutMs },
            );
            if (own(tab)) throw closed();
            if (nativeResult.type === "delivered") {
              if (action.type !== "page.capture")
                throw new PhoneBrowserError(
                  "unsupported-operation",
                  "Invalid native action result.",
                );
              return;
            }
            if (nativeResult.type !== action.type)
              throw new PhoneBrowserError(
                "unsupported-operation",
                "The native action result mismatched.",
              );
            result = BrowserActionResultSchema.parse(nativeResult);
          }
        }
      }
      await this.#publish(channel.session);
      await this.#send(channel, {
        type: "agent.result",
        attachmentId: message.attachmentId,
        requestId: message.requestId,
        result,
      });
    } catch (error) {
      const code = error instanceof PhoneBrowserError ? error.code : "forbidden";
      const tab = message.request.surfaceId ? this.#tabs.get(message.request.surfaceId) : undefined;
      if (code === "dialog-open" && tab && !tab.dialog) {
        let stop = () => {};
        try {
          await this.#bounded(
            channel.epoch,
            () =>
              new Promise<void>((resolve) => {
                stop = this.subscribeTab(tab.id, () => {
                  if (tab.dialog || tab.state === "closed") resolve();
                });
                if (tab.dialog || tab.state === "closed") resolve();
              }),
            Math.max(1, deadline - this.#clock.now()),
          );
        } catch {
        } finally {
          stop();
        }
      }
      const dialog = tab?.dialog;
      await this.#send(channel, {
        type: "agent.error",
        attachmentId: message.attachmentId,
        requestId: message.requestId,
        error: {
          code: code === "dialog-open" && !dialog ? "outcome-unknown" : code,
          message: phoneBrowserMessage(error),
          ...(code === "dialog-open" && dialog ? { dialog } : {}),
        },
      });
    }
  }

  async #cdpSession(
    channel: PhoneChannel,
    actorToken: string,
    attachmentId: string,
  ): Promise<PhoneCdpSession> {
    const attachment = this.#attachments.get(attachmentId);
    if (attachment?.channel !== channel || attachment.actorToken !== actorToken)
      throw new PhoneBrowserError("forbidden", "The agent attachment ended.");
    const key = `${channel.id}:${attachmentId}`;
    let pending = this.#cdp.get(key);
    if (!pending) {
      pending = this.#bounded(channel.epoch, async () => {
        const permit = await this.#native.authorizeCdp({
          epoch: channel.epoch,
          channelId: channel.id,
          actorToken,
          attachmentId,
        });
        this.#assertEpoch(channel.epoch);
        return new PhoneCdpSession(this.#native, {
          sessionId: channel.session.id,
          epoch: channel.epoch,
          ...permit,
          uuid: this.#uuid,
          homeAddresses: this.#homeAddresses,
          tabs: () => [...channel.session.tabs.values()],
          ref: (tab) => this.#ref(tab),
          resume: (tab) => this.#claimCovered(tab, { channel, attachmentId: permit.attachmentId }),
          create: (url) =>
            this.#createTab(
              channel.session,
              `bsf_${this.#uuid()}`,
              url,
              undefined,
              undefined,
              `cdp:${attachmentId}`,
            ),
          close: (tab) => this.#closeTab(channel.session, tab),
          event: (event) => {
            void this.#send(channel, { type: "cdp.event", event }).catch(() => undefined);
          },
          execute: (tab, work, independent) => this.#tabOperation(tab, work, { independent }),
          dialog: (tab, accept, promptText) => {
            if (!tab.dialog) throw new PhoneBrowserError("stale-dialog", "No dialog is open.");
            return this.#dialog(tab, tab.dialog.id, accept, promptText, channel.id);
          },
        });
      });
      this.#cdp.set(key, pending);
    }
    return pending;
  }

  async #dialog(
    tab: PhoneTab,
    dialogId: string,
    accept: boolean,
    promptText?: string,
    channelId?: string,
  ): Promise<void> {
    const reference = this.#ref(tab);
    let answers = this.#dialogAnswers.get(tab);
    if (tab.dialog?.id !== dialogId || answers?.has(dialogId))
      throw new PhoneBrowserError("stale-dialog", "The dialog was already answered.");
    if (!answers) this.#dialogAnswers.set(tab, (answers = new Map()));
    const currentAnswers = answers;
    currentAnswers.set(dialogId, "pending");
    let submitted = false;
    const submit = async () => {
      submitted = true;
      try {
        const answer = { dialogId, accept, ...(promptText === undefined ? {} : { promptText }) };
        if (channelId !== undefined)
          await this.#native.respondDialog({ ...reference, channelId, ...answer });
        else
          await this.#asPerson(() => this.#native.respondDialog({ ...this.#ref(tab), ...answer }));
      } catch (error) {
        if (!(error instanceof PhoneBrowserError && error.code === "outcome-unknown"))
          currentAnswers.delete(dialogId);
        throw error;
      }
      const session = this.#sessions.get(tab.sessionId);
      if (!session || this.#dialogAnswers.get(tab) !== currentAnswers) return;
      currentAnswers.set(dialogId, "answered");
      if (tab.dialog?.id !== dialogId) return;
      tab.dialog = null;
      this.#publishTab(tab);
      this.#dialogEvents(tab);
      await this.#broadcast(session, {
        type: "browser.dialog.changed",
        surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
        dialog: null,
      });
    };
    try {
      if (channelId === undefined) await submit();
      else await this.#bounded(reference.epoch, submit, 20_000, () => submitted);
    } finally {
      if (!submitted) currentAnswers.delete(dialogId);
    }
  }

  #admitInput(tab: PhoneTab, message: BrowserClientMessage): void {
    const contextId =
      "edit" in message
        ? message.edit.contextId
        : "composition" in message
          ? message.composition.contextId
          : undefined;
    if (contextId && contextId !== tab.editingContextId)
      throw new PhoneBrowserError("stale-document", "The editing context changed.");
    if (
      message.producerId &&
      message.inputSequence !== undefined &&
      message.inputGeneration !== undefined
    ) {
      const key = `${tab.id}:${message.producerId}`;
      const previous = this.#inputSequences.get(key);
      if (
        previous &&
        (message.inputGeneration < previous.generation ||
          (message.inputGeneration === previous.generation &&
            (message.inputSequenceStart ?? message.inputSequence) <= previous.sequence))
      )
        throw new PhoneBrowserError("forbidden", "The input lane is retired.");
      this.#inputSequences.set(key, {
        generation: message.inputGeneration,
        sequence: message.inputSequence,
      });
    }
  }

  async #createTab(
    session: PhoneSession,
    id: string,
    url: string,
    viewport = { width: 390, height: 760 },
    navigationId?: string,
    allocationPermit = session.allocationPermit,
  ): Promise<PhoneTab> {
    BrowserSurfaceIdSchema.parse(id);
    if (session.closing)
      throw new PhoneBrowserError("target-closed", "The browser session is closing.");
    phoneNavigationUrl(url);
    const retained = this.#tabs.get(id);
    const previous = retained ? this.#sessions.get(retained.sessionId) : undefined;
    const adoptLive = !!retained && isLive(retained);
    const keepMounted =
      retained?.deviceOwned && retained.state === "live-visible" && !previous?.remote;
    const restore =
      retained &&
      previous &&
      !previous.closing &&
      !previous.channels.size &&
      (!previous.remote || previous.remote.subject === session.remote?.subject) &&
      previous !== session &&
      ((previous.identity.kind === "profile-local" &&
        session.identity.kind === "profile-local" &&
        sameBinding(previous.identity.binding, session.identity.binding)) ||
        (retained.deviceOwned &&
          previous.personOwned &&
          session.localGuest &&
          previous.localGuest === session.localGuest &&
          session.remote?.initialSurfaceId === id &&
          session.initialId === id));
    if (
      session.closed.has(id) ||
      ((retained || (session.localGuest && id === session.initialId)) && !restore) ||
      this.#opening.has(id)
    )
      throw new PhoneBrowserError("target-closed", "The surface ID was already used.");
    if (!allocationPermit || !session.remote)
      throw new PhoneBrowserError("forbidden", "A remote allocation permit is required.");
    this.#assertProfileAvailable(session);
    const epoch = this.#epoch;
    const opening: TabOpening = { session };
    this.#opening.set(id, opening);
    const initial = await this.#bounded(epoch, () =>
      this.#native.createTab({
        epoch,
        tabId: id,
        sessionId: session.id,
        allocationPermit,
        storeHandle: session.storeHandle,
        state: "retained",
        ...(restore
          ? {
              restoreFrom: {
                sessionId: retained.sessionId,
                generation: retained.metadata.generation,
              },
              ...(adoptLive || !previous.remote || session.localGuest ? { adoptLive: true } : {}),
            }
          : { url, ...(navigationId ? { navigationId } : {}) }),
        viewport,
      }),
    ).finally(() => this.#opening.delete(id));
    const metadata = openingMetadata(opening, initial);
    if (
      (restore && this.#tabs.get(id) !== retained) ||
      session.closed.has(id) ||
      session.closing ||
      (session.identity.kind === "profile-local" && this.#profileErased(session.identity.binding))
    ) {
      this.#markSessionClosed(session, id);
      if (restore && this.#tabs.get(id) === retained)
        await this.#closeTab(previous, retained, true);
      await this.#native.destroyTab({
        epoch,
        sessionId: session.id,
        tabId: id,
        generation: metadata.generation,
      });
      throw new PhoneBrowserError("target-closed", "The tab closed while opening.");
    }
    if (restore) {
      if (!keepMounted && this.#visible === id) {
        this.#visible = null;
        this.#visibleHostId = null;
      }
      if (this.#covered?.tabId === id) this.#covered = null;
      previous.tabs.delete(id);
      if (previous.activeId === id) previous.activeId = previous.tabs.keys().next().value ?? null;
      this.#dialogAnswers.delete(retained);
    }
    const tab = this.#newTab(
      session,
      id,
      metadata,
      restore ? retained.openerId : null,
      restore ? retained.lastDocumentId : undefined,
      !!restore && retained.deviceOwned,
      keepMounted ? "live-visible" : "retained",
      restore ? retained.tabGeneration : undefined,
    );
    if (restore) tab.presentationGeneration = retained.presentationGeneration;
    if (restore && retained.state === "discarded") {
      tab.state = "discarded";
      this.#publishTab(tab);
    }
    if (
      restore &&
      !previous.tabs.size &&
      ![...this.#opening.values()].some((entry) => entry.session === previous)
    ) {
      this.#sessions.delete(previous.id);
      await this.#native.finishSessionFiles({ epoch, sessionId: previous.id });
    }
    return tab;
  }

  #newTab(
    session: PhoneSession,
    id: string,
    metadata: NativeTabMetadata,
    openerId: string | null,
    lastDocumentId = metadata.documentId || "pending-" + metadata.generation,
    deviceOwned = false,
    state: PhoneTab["state"] = "retained",
    tabGeneration = 1,
  ): PhoneTab {
    const tab: PhoneTab = {
      id,
      sessionId: session.id,
      order: session.revision,
      openerId,
      deviceOwned,
      tabGeneration,
      metadata: normalizeMetadata(metadata),
      lastDocumentId,
      state,
      dialog: null,
      dialogDefault: "",
      presentationGeneration: 0,
      editingContextId: null,
    };
    this.#tabs.set(id, tab);
    session.tabs.set(id, tab);
    session.activeId ??= id;
    session.revision++;
    this.#publishTab(tab);
    return tab;
  }

  async #coveredTurn(operation: () => Promise<void>): Promise<void> {
    const epoch = this.#epoch;
    let admitted = true;
    let started = false;
    const turn = this.#presentationTurn.then(() => {
      this.#assertEpoch(epoch);
      if (!admitted) throw new PhoneBrowserError("timeout", "The browser opening request expired.");
      started = true;
      return operation();
    });
    // A fence ends the wait first; the turn itself then ends unheard.
    this.#presentationTurn = turn.catch(() => undefined);
    try {
      await this.#bounded(epoch, () => turn);
    } catch (error) {
      if (
        started &&
        epoch === this.#epoch &&
        error instanceof PhoneBrowserError &&
        error.code === "timeout"
      )
        await this.#invalidate("presentation-timeout", { cause: error });
      throw error;
    } finally {
      admitted = false;
    }
  }

  /** A remote viewer follows the tab: it stays live for that viewer's input. */
  #hasFollowers(tabId: string): boolean {
    return [...this.#channels.values()].some((channel) => channel.subscriptions.has(tabId));
  }

  #claimCovered(
    tab: PhoneTab,
    owner: CoveredOwner | null,
    channel = owner?.channel,
  ): Promise<void> {
    const epoch = this.#epoch;
    return this.#coveredTurn(async () => {
      if (!channel || this.#channels.get(channel.id) !== channel)
        throw new PhoneBrowserError("forbidden", "The browser connection ended.");
      if (tab.state === "closed")
        throw new PhoneBrowserError("target-closed", "This tab has closed.");
      if (isLive(tab)) {
        if (
          this.#covered?.tabId === tab.id &&
          this.#covered.owner &&
          (!owner ||
            this.#covered.owner.channel !== owner.channel ||
            this.#covered.owner.attachmentId !== owner.attachmentId)
        )
          throw new PhoneBrowserError(
            "target-suspended",
            owner
              ? "Another agent is using this phone's browser."
              : "An agent is using this phone's browser.",
          );
        if (this.#covered?.tabId === tab.id && !this.#covered.owner && owner)
          this.#covered.owner = owner;
        return;
      }
      await this.#vacateCovered(owner, channel);
      this.#assertEpoch(epoch);
      if (this.#channels.get(channel.id) !== channel)
        throw new PhoneBrowserError("forbidden", "The browser connection ended.");
      this.#covered = { tabId: tab.id, owner };
      try {
        await this.#makeLive(tab, "live-covered");
      } catch (error) {
        if (isLive(tab)) await this.#invalidate("resume-failed");
        else if (this.#covered?.tabId === tab.id) this.#covered = null;
        throw error;
      }
    });
  }

  async #vacateCovered(owner: CoveredOwner | null, channel: PhoneChannel): Promise<void> {
    if (this.#channels.get(channel.id) !== channel)
      throw new PhoneBrowserError("forbidden", "The browser connection ended.");
    const previous = this.#covered;
    if (
      previous?.owner &&
      (!owner ||
        previous.owner.channel !== owner.channel ||
        previous.owner.attachmentId !== owner.attachmentId)
    )
      throw new PhoneBrowserError(
        "target-suspended",
        owner
          ? "Another agent is using this phone's browser."
          : "An agent is using this phone's browser.",
      );
    if (previous && !previous.owner && !owner && this.#hasFollowers(previous.tabId))
      throw new PhoneBrowserError(
        "target-suspended",
        "Another device is using this phone's browser.",
      );
    if (previous) {
      const held = this.#tabs.get(previous.tabId);
      if (held) {
        await this.#retain(held);
        await this.#publish(this.#requireSession(held.sessionId));
      }
    }
  }

  #releaseCovered(
    owner?: { channel: PhoneChannel; attachmentId?: string },
    tabId?: string,
  ): Promise<void> {
    return this.#coveredTurn(async () => {
      const held = this.#covered;
      if (!held || (tabId && held.tabId !== tabId)) return;
      if (owner && !held.owner) return;
      if (
        held.owner &&
        (!owner ||
          held.owner.channel !== owner.channel ||
          (owner.attachmentId && held.owner.attachmentId !== owner.attachmentId))
      )
        return;
      if (this.#hasFollowers(held.tabId)) {
        held.owner = null;
        return;
      }
      const tab = this.#tabs.get(held.tabId);
      if (tab) {
        await this.#retain(tab);
        await this.#publish(this.#requireSession(tab.sessionId));
      }
    });
  }

  async #makeLive(
    tab: PhoneTab,
    state: "live-visible" | "live-covered",
    activate?: () => Promise<NativeTabMetadata>,
  ): Promise<void> {
    const epoch = this.#epoch;
    const metadata = activate
      ? await this.#bounded(epoch, activate)
      : isLive(tab)
        ? tab.metadata
        : await this.#bounded(epoch, () => this.#native.resumeTab(this.#ref(tab)));
    this.#assertEpoch(epoch);
    if (tab.state === "closed")
      throw new PhoneBrowserError("target-closed", "The tab closed while resuming.");
    this.#acceptMetadata(tab, metadata);
    tab.state = state;
    this.#publishTab(tab);
  }

  /** Ends a live page's turn once its work is done. One `replaced` is put away by the next. */
  async #retain(tab: PhoneTab, replaced = false): Promise<void> {
    if (!isLive(tab)) return;
    const reference = this.#ref(tab);
    this.#retaining.add(tab.id);
    this.#tabTurns.set(tab.id, (this.#tabTurns.get(tab.id) ?? 0) + 1);
    try {
      await this.#bounded(reference.epoch, () =>
        Promise.allSettled(this.#tabWork.get(tab.id) ?? []),
      );
      const interrupted = !replaced && this.#lifecyclePhase === "interrupted";
      if (!replaced) await this.#putAway(tab, reference, interrupted);
      if (this.#sessions.get(tab.sessionId)?.closed.has(tab.id)) return;
      if (this.#visible === tab.id) {
        this.#visible = null;
        this.#visibleHostId = null;
      }
      if (this.#covered?.tabId === tab.id) this.#covered = null;
      tab.state = "retained";
      tab.dialog = null;
      this.#publishTab(tab);
      if (interrupted) {
        // A native fence parks the now-unmounted view even while foreground-only APIs are paused.
        await this.#invalidate("local-presentation-parked");
      }
    } catch (error) {
      if (!replaced && !this.#movedOn(reference.epoch))
        await this.#invalidate("retain-failed", { cause: error });
      throw error;
    } finally {
      this.#retaining.delete(tab.id);
    }
  }

  async #putAway(tab: PhoneTab, reference: NativeTabRef, interrupted: boolean): Promise<void> {
    const { presentationGeneration } = tab;
    try {
      await this.#native.unmountTab({ ...reference, presentationGeneration });
      this.#assertEpoch(reference.epoch);
      if (interrupted) return;
      await this.#native.suspendTab({ ...reference, state: "retained" });
      this.#assertEpoch(reference.epoch);
    } catch (error) {
      // A fence already put it away.
      const away = error instanceof PhoneBrowserError && error.code === "target-suspended";
      if (!away || error.reason !== undefined) throw error;
    }
  }

  async #discard(tab: PhoneTab): Promise<void> {
    if (tab.state === "closed" || tab.state === "discarded") return;
    const reference = this.#ref(tab);
    await this.#native.suspendTab({ ...reference, state: "discarded" });
    this.#assertEpoch(reference.epoch);
    if (this.#sessions.get(tab.sessionId)?.closed.has(tab.id)) return;
    tab.state = "discarded";
    tab.dialog = null;
    if (this.#covered?.tabId === tab.id) this.#covered = null;
    if (!this.#tabWork.get(tab.id)?.size) {
      this.#tabTurns.delete(tab.id);
      this.#lanes.delete(tab.id);
      this.#tabWork.delete(tab.id);
    }
    this.#publishTab(tab);
  }

  async #closeTab(
    session: PhoneSession,
    tab: PhoneTab,
    nativeClosed = false,
    sync = tab.deviceOwned,
  ): Promise<void> {
    if (session.closed.has(tab.id)) return;
    if (sync && !this.#disposed) {
      this.#local.closed.add(BrowserSurfaceIdSchema.parse(tab.id));
      this.#local.scheduleSync();
    }
    this.#markSessionClosed(session, tab.id);
    session.tabs.delete(tab.id);
    this.#tabs.delete(tab.id);
    this.#tabTurns.delete(tab.id);
    this.#lanes.delete(tab.id);
    this.#tabWork.delete(tab.id);
    for (const [key, entry] of this.#clipboard) if (entry.tab === tab) this.#clipboard.delete(key);
    session.revision++;
    tab.state = "closed";
    tab.dialog = null;
    this.#dialogAnswers.delete(tab);
    if (this.#visible === tab.id) {
      this.#visible = null;
      this.#visibleHostId = null;
    }
    if (this.#covered?.tabId === tab.id) this.#covered = null;
    if (session.activeId === tab.id) session.activeId = session.tabs.keys().next().value ?? null;
    this.#publishTab(tab);
    // Retire an empty local context before awaiting its wipe. A new Guest tab opened
    // in the meantime must never join a context that is being erased.
    const finish =
      !session.closing &&
      !session.channels.size &&
      !session.tabs.size &&
      ![...this.#opening.values()].some((entry) => entry.session === session);
    if (finish && !session.remote) this.#sessions.delete(session.id);
    if (!nativeClosed) await this.#asPerson(() => this.#native.destroyTab(this.#ref(tab)));
    if (sync) void this.#publish(session).catch(() => undefined);
    else await this.#publish(session);
    if (finish && !session.channels.size && !session.tabs.size) {
      this.#sessions.delete(session.id);
      await this.#native.finishSessionFiles({
        epoch: this.#epoch,
        sessionId: session.id,
      });
    }
  }

  async #closeChannel(channel: PhoneChannel): Promise<void> {
    this.#channels.delete(channel.id);
    channel.session.channels.delete(channel.id);
    const covered = this.#covered;
    await this.#releaseCovered({ channel });
    if (covered && !covered.owner && channel.subscriptions.has(covered.tabId))
      await this.#releaseCovered(undefined, covered.tabId);
    for (const [id, attachment] of this.#attachments)
      if (attachment.channel === channel) this.#attachments.delete(id);
    for (const key of this.#clipboard.keys())
      if (key.startsWith(`${channel.id}:`)) this.#clipboard.delete(key);
    for (const [key, pending] of this.#cdp)
      if (key.startsWith(`${channel.id}:`)) {
        this.#cdp.delete(key);
        await pending.then((cdp) => cdp.close()).catch(() => undefined);
      }
    for (const stream of channel.media)
      await this.#native.stopMedia({ epoch: this.#epoch, stream }).catch(() => undefined);
    await this.#native.closeChannel({ epoch: this.#epoch, channelId: channel.id, code: 1000 });
    if (!channel.session.channels.size) {
      const session = channel.session;
      for (const tab of session.tabs.values()) {
        if (session.identity.kind === "fresh" && !session.personOwned)
          await this.#closeTab(session, tab);
        else if (tab.state === "live-covered") await this.#retain(tab);
      }
    }
  }

  async #endSession(session: PhoneSession): Promise<void> {
    if (session.closing) return;
    session.closing = true;
    // Its pages are gone from here at once, however long the rest takes and even if it fails.
    try {
      await Promise.all([
        this.#broadcast(session, { type: "browser.status", state: "closing" }),
        ...[...session.tabs.values()].map((tab) => this.#closeTab(session, tab)),
      ]);
      await this.#broadcast(session, { type: "browser.status", state: "closed" });
      for (const id of session.channels) {
        const channel = this.#channels.get(id);
        if (channel) await this.#closeChannel(channel);
      }
    } finally {
      this.#sessions.delete(session.id);
      await this.#native.finishSessionFiles({
        epoch: this.#epoch,
        sessionId: session.id,
      });
    }
  }

  #acceptMetadata(tab: PhoneTab, metadata: NativeTabMetadata): boolean {
    if (tab.state === "closed") return false;
    if (
      metadata.generation < tab.metadata.generation ||
      (metadata.generation === tab.metadata.generation &&
        (metadata.revision < tab.metadata.revision ||
          metadata.geometryRevision < tab.metadata.geometryRevision))
    )
      return false;
    if (metadata.navigationError?.code === "-999") return false;
    if (metadata.documentId !== tab.metadata.documentId) {
      tab.dialog = null;
      this.#dialogAnswers.delete(tab);
      tab.editingContextId = null;
      for (const [key, entry] of this.#clipboard)
        if (entry.tab === tab) this.#clipboard.delete(key);
    }
    const merged =
      metadata.history === undefined && tab.metadata.history !== undefined
        ? { ...metadata, history: tab.metadata.history }
        : metadata;
    tab.metadata = normalizeMetadata(merged);
    if (metadata.residency === "discarded") tab.state = "discarded";
    if (metadata.documentId) tab.lastDocumentId = metadata.documentId;
    return true;
  }

  #publishTab(tab: PhoneTab): void {
    const session = this.#sessions.get(tab.sessionId);
    for (const id of session?.channels ?? []) {
      const channel = this.#channels.get(id);
      if (channel) channel.stream.publisher.mark(tab.id);
    }

    this.#local.publish(tab, session);
    for (const [attachmentId, attachment] of this.#attachments) {
      if (attachment.channel.session.id !== tab.sessionId) continue;
      void this.#send(attachment.channel, {
        type: "agent.event",
        attachmentId,
        event:
          tab.state === "closed"
            ? { type: "surface.closed", surfaceId: BrowserSurfaceIdSchema.parse(tab.id) }
            : { type: "surface.changed", binding: actionBinding(tab) },
      }).catch(() => undefined);
    }
    for (const pending of this.#cdp.values())
      void pending.then((cdp) => cdp.surfaceChanged(tab)).catch(() => undefined);
  }

  #dialogEvents(tab: PhoneTab): void {
    for (const [attachmentId, attachment] of this.#attachments) {
      if (attachment.channel.session.id !== tab.sessionId) continue;
      void this.#send(attachment.channel, {
        type: "agent.event",
        attachmentId,
        event: {
          type: "dialog.changed",
          surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
          dialog: tab.dialog,
        },
      }).catch(() => undefined);
    }
  }

  async #publishChannel(channel: PhoneChannel): Promise<void> {
    if (!channel.held) await channel.stream.flush((message) => this.#send(channel, message));
  }

  async #publish(session: PhoneSession): Promise<void> {
    for (const id of session.channels) {
      const channel = this.#channels.get(id);
      if (!channel) continue;
      channel.stream.publisher.markMeta();
      await this.#publishChannel(channel);
    }
  }

  async #broadcast(session: PhoneSession, message: BrowserRuntimeServerMessage): Promise<void> {
    for (const id of session.channels) {
      const channel = this.#channels.get(id);
      if (channel) await this.#send(channel, message);
    }
  }

  async #send(
    channel: PhoneChannel,
    message: BrowserRuntimeServerMessage,
    held = false,
  ): Promise<void> {
    if (message.type === "browser.editing" && !channel.claims.basicInput) return;
    if (
      channel.epoch !== this.#epoch ||
      this.#channels.get(channel.id) !== channel ||
      !this.#connection
    )
      return;
    if (channel.held && !held && message.type !== "browser.snapshot") {
      channel.held.push(message);
      return;
    }
    if (message.type === "clipboard.result")
      this.#clipboard.delete(`${channel.id}:${message.operationId}`);
    await this.#sendRelay({
      ...this.#connection.fence,
      type: "browser.server-message",
      channelId: channel.id,
      capability: channel.capability,
      message: BrowserRuntimeServerMessageSchema.parse(message),
    });
  }

  async #sendRelay(message: BrowserRelayToHostMessage): Promise<void> {
    await this.#native.sendRelay({
      epoch: this.#epoch,
      message: BrowserRelayToHostMessageSchema.parse(message),
    });
  }

  async #revokeProfile(bindingId: string): Promise<void> {
    this.#erasingProfiles.add(bindingId);
    this.#pendingProfileCommit.delete(bindingId);
    this.#syncReadyProfiles();
    const sessions = [...this.#sessions.values()].filter(
      ({ identity }) =>
        identity.kind === "profile-local" && identity.binding.bindingId === bindingId,
    );
    await Promise.all(sessions.map((session) => this.#endSession(session)));
  }

  async #readProfiles(epoch: number): Promise<void> {
    const profiles = await this.#bounded(epoch, () =>
      this.#native.listProfiles({ epoch, deploymentId: this.#deploymentId }),
    );
    this.#profiles.clear();
    for (const profile of profiles) {
      this.#assertBinding(profile.binding);
      this.#profiles.set(profile.binding.bindingId, profile);
    }
    this.#syncReadyProfiles();
    await Promise.all(
      profiles
        .filter(
          ({ phase, binding }) =>
            phase === "deleted" && !this.#erasingProfiles.has(binding.bindingId),
        )
        .map(({ binding }) => this.#revokeProfile(binding.bindingId)),
    );
    this.#assertEpoch(epoch);
  }

  async #inventory(): Promise<void> {
    if (!this.#connection || !this.#identity || !this.descriptor) return;
    const connection = connectionKey(this.#connection.fence);
    if (this.#inventoryConnection === connection) return;
    const epoch = this.#epoch;
    const fence = this.#connection.fence;
    await this.#readProfiles(epoch);
    this.#assertEpoch(epoch);
    if (this.#connection?.fence !== fence) return;
    await this.#sendRelay({
      ...fence,
      module: "browser",
      type: "browser.profile.inventory",
      storageInstanceId: this.#identity.storageInstanceId,
      engine: this.#identity.platform === "ios" ? "wkwebview" : "android-webview",
      complete: true,
      profiles: [...this.#profiles.values()],
    });
    this.#inventoryConnection = connection;
  }

  #assertBinding(binding: LocalProfileBinding): void {
    if (
      binding.deploymentId !== this.#deploymentId ||
      binding.runnerId !== this.#runnerId ||
      binding.storageInstanceId !== this.#identity?.storageInstanceId ||
      binding.engine !== (this.#identity.platform === "ios" ? "wkwebview" : "android-webview")
    )
      throw new PhoneBrowserError("forbidden", "The profile belongs to another device.");
  }

  #sameCapability(
    left: BrowserCapabilityReference,
    right: BrowserCapabilityReference | null,
  ): boolean {
    return (
      right !== null &&
      left.runtimeId === right.runtimeId &&
      left.capabilityLeaseId === right.capabilityLeaseId &&
      left.capabilityGeneration === right.capabilityGeneration
    );
  }

  #assertCapability(capability: BrowserCapabilityReference): void {
    if (
      !this.#sameCapability(capability, this.#capability) ||
      Date.parse(this.#capability!.expiresAt) <= this.#clock.now()
    )
      throw new PhoneBrowserError("forbidden", "The capability lease expired or was replaced.");
  }

  #requireSession(id: string): PhoneSession {
    const session = this.#sessions.get(id);
    if (!session) throw new PhoneBrowserError("target-closed", "The browser session is closed.");
    return session;
  }

  #requireChannel(id: string): PhoneChannel {
    const channel = this.#channels.get(id);
    if (!channel) throw new PhoneBrowserError("forbidden", "The browser channel is closed.");
    return channel;
  }

  #requireTab(session: PhoneSession, id: unknown): PhoneTab {
    const tab = typeof id === "string" ? session.tabs.get(id) : undefined;
    if (!tab || tab.state === "closed")
      throw new PhoneBrowserError("target-closed", "The browser tab is closed.");
    return tab;
  }

  #ref(tab: PhoneTab): NativeDocumentRef {
    return {
      epoch: this.#epoch,
      sessionId: tab.sessionId,
      tabId: tab.id,
      generation: tab.metadata.generation,
      documentId: tab.metadata.documentId,
      geometryRevision: tab.metadata.geometryRevision,
    };
  }

  #assertLive(tab: PhoneTab): void {
    if (!isLive(tab) || this.#retaining.has(tab.id))
      throw new PhoneBrowserError("target-suspended", "The browser tab is suspended.");
  }

  #assertEpoch(epoch: number): void {
    if (epoch !== this.#epoch || this.#disposed)
      throw new PhoneBrowserError("forbidden", "The native epoch was retired.");
  }

  async #tabOperation<Result>(
    tab: PhoneTab,
    operation: () => Promise<Result>,
    options: { independent?: boolean; timeout?: number } = {},
  ): Promise<Result> {
    const epoch = this.#epoch;
    const ref = this.#ref(tab);
    const turn = this.#tabTurns.get(tab.id) ?? 0;
    let admitted = true;
    let submitted = false;
    const execute = () => {
      if (!admitted) throw new PhoneBrowserError("timeout", "The queued operation expired.");
      this.#assertEpoch(epoch);
      this.#assertLive(tab);
      if ((this.#tabTurns.get(tab.id) ?? 0) !== turn)
        throw new PhoneBrowserError(
          "target-suspended",
          "The browser tab was put to sleep before this operation ran.",
        );
      if (tab.metadata.documentId !== ref.documentId)
        throw new PhoneBrowserError("stale-document", "The document changed in the input lane.");
      submitted = true;
      return operation();
    };
    const work = options.independent
      ? Promise.resolve().then(execute)
      : (this.#lanes.get(tab.id) ?? Promise.resolve()).catch(() => undefined).then(execute);
    if (!options.independent) this.#lanes.set(tab.id, work);
    const pending = this.#tabWork.get(tab.id) ?? new Set<Promise<unknown>>();
    this.#tabWork.set(tab.id, pending);
    pending.add(work);
    void work
      .finally(() => {
        pending.delete(work);
        if (!pending.size && this.#tabWork.get(tab.id) === pending) {
          this.#tabWork.delete(tab.id);
          if (this.#lanes.get(tab.id) === work) this.#lanes.delete(tab.id);
        }
      })
      .catch(() => undefined);
    try {
      return await this.#bounded(
        epoch,
        () => work,
        options.timeout,
        () => submitted && !options.independent,
      );
    } finally {
      admitted = false;
    }
  }

  async #bounded<Result>(
    epoch: number,
    work: () => Promise<Result>,
    timeout = 20_000,
    write: boolean | (() => boolean) = false,
    { mayAdvanceEpoch = false }: { mayAdvanceEpoch?: boolean } = {},
  ): Promise<Result> {
    this.#assertEpoch(epoch);
    const signal = this.#abort.signal;
    let cancelTimer = () => {};
    let abort = () => {};
    const unknownOutcome = () => (typeof write === "function" ? write() : write);
    const interruption = new Promise<never>((_resolve, reject) => {
      abort = () =>
        reject(
          !unknownOutcome() && signal.reason instanceof PhoneBrowserError
            ? signal.reason
            : new PhoneBrowserError(
                unknownOutcome() ? "outcome-unknown" : "forbidden",
                "The browser operation was fenced.",
              ),
        );
      signal.addEventListener("abort", abort, { once: true });
      cancelTimer = this.#clock.schedule(this.#clock.now() + timeout, () =>
        reject(
          new PhoneBrowserError(
            unknownOutcome() ? "outcome-unknown" : "timeout",
            "The browser operation exceeded its deadline.",
          ),
        ),
      );
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          this.#assertEpoch(epoch);
          return work();
        }),
        interruption,
      ]);
      if (mayAdvanceEpoch) signal.throwIfAborted();
      this.#assertEpoch(mayAdvanceEpoch ? this.#epoch : epoch);
      return result;
    } finally {
      cancelTimer();
      signal.removeEventListener("abort", abort);
    }
  }

  #retireConnection(): void {
    if (this.#connection)
      rememberBounded(
        this.#retiredConnections,
        connectionKey(this.#connection.fence),
        maxRetiredConnections,
      );
    this.#connection = null;
  }

  #armLease(): void {
    this.#cancelLease?.();
    const deadline = Math.min(
      this.#connection?.deadline ?? Infinity,
      this.#capability ? Date.parse(this.#capability.expiresAt) : Infinity,
    );
    if (Number.isFinite(deadline))
      this.#cancelLease = this.#clock.schedule(deadline, () => {
        this.#retireConnection();
        void this.#invalidate("lease-expired").catch(() => undefined);
      });
  }

  async #invalidate(
    reason: string,
    {
      nativeParked = false,
      nativeFenced = false,
      cause,
    }: {
      nativeParked?: boolean;
      nativeFenced?: boolean;
      cause?: unknown;
    } = {},
  ): Promise<void> {
    const visible = this.#visible ? this.#tabs.get(this.#visible) : undefined;
    const keepVisible = visible?.state === "live-visible" && !nativeParked;
    if (!keepVisible) {
      this.#visible = null;
      this.#visibleHostId = null;
    }

    if (!nativeFenced) this.#epoch = Math.max(this.#epoch, this.#native.fence(reason));
    const epoch = this.#epoch;
    this.#abort.abort(cause);
    this.#abort = new AbortController();
    this.#cancelLease?.();
    this.#cancelLease = null;
    this.#capability = null;
    this.#channels.clear();
    this.#sessionStarts.clear();
    this.#attachments.clear();
    this.#actionRequests.clear();
    this.#clipboard.clear();
    this.#inputSequences.clear();
    this.#lanes.clear();
    this.#presentationTurn = Promise.resolve();
    this.#tabWork.clear();
    this.#tabTurns.clear();
    this.#retaining.clear();
    this.#cdp.clear();
    this.#covered = null;
    for (const session of this.#sessions.values()) session.channels.clear();
    for (const tab of this.#tabs.values()) {
      if (!keepVisible || tab !== visible) {
        if (isLive(tab)) {
          tab.state = "retained";
        }
        tab.dialog = null;
      }
      this.#publishTab(tab);
    }
    if (this.#disposed || reason === "lifecycle-background" || reason === "capability-revoked") {
      const closing = [...this.#sessions.values()].filter(
        (session) => this.#disposed || (session.identity.kind === "fresh" && !session.personOwned),
      );
      await Promise.all(
        closing.flatMap((session) =>
          [...session.tabs.values()].map((tab) => this.#closeTab(session, tab)),
        ),
      );
    }
    if (this.#disposed) return;
    this.#assertEpoch(epoch);
  }
}

function navigationMetadata(
  event: Extract<PhoneBrowserNativeEvent, { metadata: NativeTabMetadata }>,
): NativeTabMetadata {
  return event.type === "navigationFailed"
    ? { ...event.metadata, navigationFailed: true }
    : event.metadata;
}

function openingMetadata({ latest }: TabOpening, initial: NativeTabMetadata): NativeTabMetadata {
  if (latest?.generation === initial.generation && latest.revision > initial.revision) {
    return latest.history === undefined && initial.history !== undefined
      ? { ...latest, history: initial.history }
      : latest;
  }
  return initial;
}

function ownerGuestViewer(
  claims: BrowserAttachTicketClaims,
  guest: NonNullable<PhoneSession["localGuest"]>,
  tabId: string,
): boolean {
  return (
    claims.identity.kind === "fresh" &&
    claims.subject === guest.ownerId &&
    claims.creationOrigin === "person" &&
    claims.actor === "person" &&
    claims.access === "read-write" &&
    claims.tabRestoreVersion === 1 &&
    claims.initialSurfaceId === tabId
  );
}

function isPersonUsable(claims: BrowserAttachTicketClaims): boolean {
  return claims.access === "read-write" && (claims.actor ?? claims.creationOrigin) === "person";
}

function capabilityReference(lease: BrowserCapabilityLease): BrowserCapabilityReference {
  return {
    runtimeId: lease.runtimeId,
    capabilityLeaseId: lease.capabilityLeaseId,
    capabilityGeneration: lease.capabilityGeneration,
  };
}

function connectionKey(fence: RunnerAuxiliaryFrameFence): string {
  return [
    fence.runnerId,
    fence.bootId,
    fence.connectionId,
    fence.connectionGeneration,
    fence.connectionLeaseId,
    fence.auxiliaryStreamId,
    fence.module,
  ].join(":");
}

function actionBinding(tab: PhoneTab): z.infer<typeof BrowserActionBindingSchema> {
  return {
    surfaceId: BrowserSurfaceIdSchema.parse(tab.id),
    documentId: tab.metadata.documentId || tab.lastDocumentId,
    geometryRevision: tab.metadata.geometryRevision,
    state: isLive(tab) ? "live" : "suspended",
    title: tab.metadata.title,
    url: tab.metadata.url,
  };
}

function phoneBrowserMessage(error: unknown): string {
  return error instanceof PhoneBrowserError
    ? safeMessage(error, { fallback: "", maximumLength: 1000 })
    : "The browser operation was refused.";
}

function phoneNavigationUrl(value: string): string {
  if (value === "about:blank") return value;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Invalid strings and unsupported URLs share the navigation refusal.
  }
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  )
    throw new PhoneBrowserError(
      "unsupported-operation",
      "Navigation requires HTTP(S) without credentials.",
    );
  return value;
}

function protocolError(error: unknown): ProtocolError {
  const code =
    error instanceof SessionCdpRouterError
      ? error.code === "bad_command" || error.code === "too_large"
        ? "bad_message"
        : error.code
      : error instanceof PhoneBrowserError && error.code === "forbidden"
        ? "forbidden"
        : error instanceof PhoneBrowserError && error.code === "target-closed"
          ? "not_found"
          : "conflict";
  return {
    code,
    reason: error instanceof PhoneBrowserError ? error.code : "unsupported-operation",
    message: phoneBrowserMessage(error),
    retryable: false,
  };
}
