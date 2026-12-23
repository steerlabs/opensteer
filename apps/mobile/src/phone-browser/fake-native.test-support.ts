import {
  BrowserRelayToHostMessageSchema,
  type BrowserRelayToHostMessage,
} from "@opensteer/protocol/browser-relay";
import type {
  BrowserAttachTicketClaims,
  BrowserServerMessage,
  HeldLocalProfile,
} from "@opensteer/protocol/browser";
import type { ReplayLedgerState } from "@opensteer/browser-core/attach-ticket-policy";
import {
  PhoneBrowserError,
  type Epoch,
  type NativeDocumentRef,
  type NativeQualification,
  type NativeTabMetadata,
  type NativeTabRef,
  type PhoneBrowserNativeEvent,
  type PhoneBrowserNativePort,
  type PhoneLifecyclePhase,
  type PhoneLifecycleState,
} from "./native-port.js";
import type { PhoneBrowserClock } from "./manager.js";

export class FakeClock implements PhoneBrowserClock {
  #now = Date.parse("2026-11-09T12:00:00.000Z");
  readonly #scheduled = new Map<() => void, number>();
  now = () => this.#now;
  get pendingTimers(): number {
    return this.#scheduled.size;
  }
  schedule = (deadline: number, callback: () => void) => {
    this.#scheduled.set(callback, deadline);
    return () => {
      this.#scheduled.delete(callback);
    };
  };
  advance(milliseconds: number): void {
    this.#now += milliseconds;
    for (const [callback, deadline] of this.#scheduled)
      if (deadline <= this.#now) {
        this.#scheduled.delete(callback);
        callback();
      }
  }
}

type Input<Method extends keyof PhoneBrowserNativePort> =
  NonNullable<PhoneBrowserNativePort[Method]> extends (input: infer Parameter) => unknown
    ? Parameter
    : never;
type FakeTab = {
  sessionId: string;
  presentationGeneration: number;
  mounted: boolean;
  state: "live" | "retained" | "discarded";
  metadata: NativeTabMetadata;
  loads: number;
  form: string;
  /** When it was last put away, which decides the first to go. */
  putAway: number;
};

export class FakePhoneBrowserNative implements PhoneBrowserNativePort {
  epoch = 0;
  readonly tabs = new Map<string, FakeTab>();
  readonly output: BrowserRelayToHostMessage[] = [];
  readonly profiles = new Map<string, HeldLocalProfile>();
  readonly tickets = new Map<string, BrowserAttachTicketClaims>();
  readonly permits = new Map<string, number>();
  readonly pipes = new Map<string, NativeDocumentRef & { attachmentId: string }>();
  readonly authorizations = new Set<string>();
  readonly actionAttachments = new Map<string, Input<"attachAgent">>();
  readonly submitted: string[] = [];
  readonly requests: string[] = [];
  readonly dialogsAnswered: string[] = [];
  /** Native media producers by Host stream handle, each picturing one live tab. */
  readonly media = new Map<number, Input<"startMedia">>();
  readonly calls: { method: string; input: unknown }[] = [];
  readonly #listeners = new Set<(event: PhoneBrowserNativeEvent) => Promise<void>>();
  readonly #ticketChannels = new Map<string, string>();
  readonly #permitChannels = new Map<string, string>();
  readonly #channelClaims = new Map<string, BrowserAttachTicketClaims>();
  readonly #actionPermits = new Map<string, string>();
  transportBlocked = false;
  transportQueueBytes = 0;
  #pendingPicture: { channelId: string; tabId: string } | null = null;
  replay: ReplayLedgerState = { version: 1, highWaterAt: 0, entries: [] };
  actionGate: (() => Promise<void>) | null = null;
  #lifecycle: PhoneLifecycleState = { phase: "active", seq: 1 };
  foreground = true;
  actionError: PhoneBrowserError | null = null;
  erasure: "deleted" | "pending-restart" = "deleted";
  mountError: PhoneBrowserError | null = null;
  #next = 0;
  #covered: string | null = null;
  #putAways = 0;
  readonly qualification: NativeQualification;

  constructor(
    platform: "ios" | "android" = "ios",
    readonly now: () => number = () => Date.parse("2026-11-09T12:00:00.000Z"),
  ) {
    this.qualification = {
      platform,
      runtimeId: "phone-runtime",
      storageInstanceId: "11111111-1111-4111-8111-111111111111",
      browser: true,
      sharedControl: true,
      agentActions: platform === "ios",
      cdpBoundary: platform === "android",
      fileStaging: platform === "android",
    };
  }

  currentEpoch(): number {
    return this.epoch;
  }

  currentLifecycle(): PhoneLifecycleState {
    return this.#lifecycle;
  }

  async transition(phase: PhoneLifecyclePhase): Promise<void> {
    if (phase === this.#lifecycle.phase) return;
    this.#lifecycle = { phase, seq: this.#lifecycle.seq + 1 };
    this.foreground = phase === "active";
    if (phase !== "active") this.fence(phase);
    await this.emit({ type: "lifecycle", ...this.#lifecycle });
  }

  async emit(event: PhoneBrowserNativeEvent): Promise<void> {
    if (event.type === "relayCommand") {
      if (event.message.type === "browser.attach")
        this.#ticketChannels.set(event.message.attachHandle, event.message.channelId);
      else if (event.message.type === "browser.client-message" && event.authorityHandle)
        this.#ticketChannels.set(event.authorityHandle, event.message.channelId);
    }
    if (
      event.type === "relayCommand" &&
      event.message.type === "browser.client-message" &&
      event.message.message.type === "agent.action" &&
      event.message.message.request.action.type === "surface.open"
    ) {
      const message = event.message.message;
      const permit = `action:${message.requestId}`;
      this.permits.set(permit, this.now() + message.request.timeoutMs);
      this.#permitChannels.set(permit, event.message.channelId);
      this.#actionPermits.set(permit, message.attachmentId);
    }
    await Promise.all([...this.#listeners].map((listener) => listener(event)));
  }
  onEvent(listener: (event: PhoneBrowserNativeEvent) => Promise<void>) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  fence(reason: string): number {
    this.epoch++;
    this.calls.push({ method: "fence", input: reason });
    for (const tab of this.tabs.values()) {
      if (tab.state === "live" && (!tab.mounted || reason === "disposed")) {
        tab.state = "retained";
        tab.mounted = false;
      }
    }
    this.#covered = null;
    this.pipes.clear();
    this.authorizations.clear();
    this.actionAttachments.clear();
    this.permits.clear();
    this.#channelClaims.clear();
    this.#permitChannels.clear();
    this.#ticketChannels.clear();
    this.#actionPermits.clear();
    this.media.clear();
    this.drainTransport();
    return this.epoch;
  }
  #check(input: Epoch, method: string): void {
    if (input.epoch !== this.epoch)
      throw new PhoneBrowserError("target-suspended", "Stale native epoch.", "stale-epoch");
    this.calls.push({ method, input });
  }
  #tab(input: NativeTabRef, method: string): FakeTab {
    this.#check(input, method);
    const tab = this.tabs.get(input.tabId);
    if (!tab || tab.sessionId !== input.sessionId || tab.metadata.generation !== input.generation)
      throw new PhoneBrowserError("target-closed", "Stale native target.");
    return tab;
  }
  #document(input: NativeDocumentRef, method: string): FakeTab {
    const tab = this.#tab(input, method);
    if (tab.state !== "live")
      throw new PhoneBrowserError("target-suspended", "The native view is not live.");
    if (input.documentId !== tab.metadata.documentId)
      throw new PhoneBrowserError("stale-document", "Stale native document.");
    if (input.geometryRevision !== tab.metadata.geometryRevision)
      throw new PhoneBrowserError("stale-geometry", "Stale native geometry.");
    return tab;
  }
  async initialize(input: Input<"initialize">): Promise<NativeQualification> {
    this.#check(input, "initialize");
    return this.qualification;
  }
  async qualify(input: Input<"qualify">) {
    this.#check(input, "qualify");
    return this.qualification;
  }
  async setForeground(input: Input<"setForeground">) {
    this.#check(input, "setForeground");
    this.foreground = input.active;
  }
  async verifyAttach(input: Input<"verifyAttach">) {
    this.#check(input, "verifyAttach");
    const claims = this.tickets.get(input.attachHandle);
    if (!claims) throw new PhoneBrowserError("forbidden", "Unknown native ticket handle.");
    return {
      claims,
      claimsDigest: input.attachHandle,
      replayState: this.replay,
      maxReplayEntries: 128,
    };
  }
  async commitAttach(input: Input<"commitAttach">) {
    this.#check(input, "commitAttach");
    const claims = this.tickets.get(input.attachHandle);
    if (
      !claims ||
      Date.parse(claims.operationExpiresAt) <= this.now() ||
      Date.parse(claims.expiresAt) <= this.now() ||
      input.claimsDigest !== input.attachHandle ||
      this.replay.entries.some((entry) => entry.nonce === claims.nonce)
    )
      throw new PhoneBrowserError("forbidden", "The ticket was already consumed.");
    this.replay = input.replayTransition;
    this.tickets.delete(input.attachHandle);
    this.permits.set(input.attachHandle, Date.parse(claims.operationExpiresAt));
    const channelId = this.#ticketChannels.get(input.attachHandle);
    if (!channelId) throw new PhoneBrowserError("forbidden", "No native channel.");
    this.#permitChannels.set(input.attachHandle, channelId);
    if (!this.#channelClaims.has(channelId)) this.#channelClaims.set(channelId, claims);
    return input.attachHandle;
  }
  async sendRelay(input: Input<"sendRelay">) {
    this.#check(input, "sendRelay");
    this.output.push(BrowserRelayToHostMessageSchema.parse(input.message));
  }
  async closeChannel(input: Input<"closeChannel">) {
    this.#check(input, "closeChannel");
    this.#channelClaims.delete(input.channelId);
    if (this.#pendingPicture?.channelId === input.channelId) this.drainTransport();
  }
  async ensureProfile(input: Input<"ensureProfile">) {
    this.#check(input, "ensureProfile");
    if ((this.permits.get(input.allocationPermit) ?? 0) <= this.now())
      throw new PhoneBrowserError("forbidden", "No allocation permit.");
    if (input.initialized && !this.profiles.has(input.binding.bindingId))
      throw new PhoneBrowserError("forbidden", "Initialized storage is missing.");
    this.profiles.set(input.binding.bindingId, { phase: "ready", binding: input.binding });
    return input.binding.bindingId;
  }
  async listProfiles(input: Input<"listProfiles">) {
    this.#check(input, "listProfiles");
    return [...this.profiles.values()];
  }
  async eraseProfile(input: Input<"eraseProfile">) {
    this.#check(input, "eraseProfile");
    this.profiles.set(input.binding.bindingId, {
      phase: "deleted",
      binding: input.binding,
      deletionId: input.deletionId,
      erasure: this.erasure,
    });
    return this.erasure;
  }
  async eraseDeployment(input: Input<"eraseDeployment">) {
    this.#check(input, "eraseDeployment");
    for (const profile of this.profiles.values())
      await this.eraseProfile({
        epoch: input.epoch,
        binding: profile.binding,
        deletionId: "22222222-2222-4222-8222-222222222222",
      });
    return [...this.profiles.values()];
  }
  async createTab(input: Input<"createTab">) {
    this.#check(input, "createTab");
    const cdpAttachment = input.allocationPermit.startsWith("cdp:")
      ? this.actionAttachments.get(input.allocationPermit.slice(4))
      : undefined;
    if (
      cdpAttachment
        ? !this.authorizations.has(cdpAttachment.attachmentId) ||
          cdpAttachment.sessionId !== input.sessionId
        : (this.permits.get(input.allocationPermit) ?? 0) <= this.now()
    )
      throw new PhoneBrowserError("forbidden", "No allocation permit.");
    const actionAttachment = this.#actionPermits.get(input.allocationPermit);
    if (
      actionAttachment &&
      this.actionAttachments.get(actionAttachment)?.sessionId !== input.sessionId
    )
      throw new PhoneBrowserError("forbidden", "The action attachment ended.");
    const channelId = cdpAttachment?.channelId ?? this.#permitChannels.get(input.allocationPermit);
    const claims = channelId ? this.#channelClaims.get(channelId) : undefined;
    if (
      !claims ||
      claims.sessionId !== input.sessionId ||
      (claims.identity.kind === "profile-local"
        ? claims.identity.binding.bindingId !== input.storeHandle
        : input.storeHandle !== null)
    )
      throw new PhoneBrowserError("forbidden", "The profile authority changed.");
    if (input.restoreFrom) {
      const retained = this.tabs.get(input.tabId);
      if (!this.foreground)
        throw new PhoneBrowserError("forbidden", "Native views are not in the foreground.");
      if (
        !retained ||
        (retained.state === "live" && !input.adoptLive) ||
        (input.storeHandle === null &&
          (claims.actor !== "person" ||
            claims.creationOrigin !== "person" ||
            claims.access !== "read-write" ||
            claims.tabRestoreVersion !== 1 ||
            claims.initialSurfaceId !== input.tabId)) ||
        retained.sessionId !== input.restoreFrom.sessionId ||
        retained.metadata.generation !== input.restoreFrom.generation
      )
        throw new PhoneBrowserError("target-closed", "The retained tab changed.");
      if (retained.state === "live" && !retained.sessionId.startsWith("local-")) {
        retained.state = "retained";
        retained.mounted = false;
        if (this.#covered === input.tabId) this.#covered = null;
      }
      retained.sessionId = input.sessionId;
      retained.metadata = { ...retained.metadata, generation: ++this.#next };
      return retained.metadata;
    }
    return this.#allocate(input);
  }
  async createLocalTab(input: Input<"createLocalTab">) {
    this.#check(input, "createLocalTab");
    if (!input.sessionId.startsWith("local-"))
      throw new PhoneBrowserError("forbidden", "Invalid local session.");
    if (input.binding)
      this.profiles.set(input.binding.bindingId, { phase: "ready", binding: input.binding });
    const metadata = this.#allocate(input);
    this.requests.push(input.url);
    const tab = this.tabs.get(input.tabId)!;
    tab.metadata = {
      ...metadata,
      documentId: "",
      title: "",
      loading: true,
      pendingUrl: input.url,
      progress: 0,
    };
    return tab.metadata;
  }
  #allocate(input: Input<"createTab"> | Input<"createLocalTab">) {
    if (input.state === "live" && this.#covered !== null)
      throw new PhoneBrowserError("target-suspended", "Allocation claimed an occupied live place.");
    const metadata: NativeTabMetadata = {
      generation: ++this.#next,
      revision: 1,
      documentId: `document-${this.#next}`,
      geometryRevision: 1,
      captureRevision: 1,
      title: "Page",
      url: input.url ?? "about:blank",
      loading: false,
      navigationFailed: false,
      canGoBack: false,
      canGoForward: false,
      ...input.viewport,
    };
    this.tabs.set(input.tabId, {
      sessionId: input.sessionId,
      presentationGeneration: 0,
      mounted: false,
      metadata,
      state: input.state,
      loads: 1,
      form: "",
      putAway: ++this.#putAways,
    });
    if (input.state === "live") this.#covered = input.tabId;
    else this.#makeRoom();
    return metadata;
  }
  /** Native alone keeps the limit, and says which page it let go. */
  #makeRoom(): void {
    const tabs = [...this.tabs.entries()];
    const retained = tabs
      .filter(([, tab]) => tab.state === "retained")
      .sort(([, left], [, right]) => left.putAway - right.putAway);
    const room = tabs.some(([, tab]) => tab.mounted) ? 4 : 5;
    for (const [tabId, tab] of retained.slice(0, Math.max(0, retained.length - room))) {
      tab.state = "discarded";
      tab.metadata = {
        ...tab.metadata,
        revision: tab.metadata.revision + 1,
        residency: "discarded",
      };
      const { sessionId, metadata } = tab;
      void this.emit({
        type: "tabChanged",
        epoch: this.epoch,
        sessionId,
        tabId,
        generation: metadata.generation,
        metadata,
      });
    }
  }
  async destroyTab(input: Input<"destroyTab">) {
    this.#tab(input, "destroyTab");
    this.tabs.delete(input.tabId);
    for (const [stream, producer] of this.media)
      if (producer.tabId === input.tabId) this.media.delete(stream);
    if (this.#covered === input.tabId) this.#covered = null;
  }
  async suspendTab(input: Input<"suspendTab">) {
    const tab = this.#tab(input, "suspendTab");
    tab.state = input.state;
    tab.mounted = false;
    tab.putAway = ++this.#putAways;
    if (this.#covered === input.tabId) this.#covered = null;
    this.#makeRoom();
  }
  async resumeTab(input: Input<"resumeTab">) {
    const tab = this.#tab(input, "resumeTab");
    this.#covered = input.tabId;
    return this.#activate(tab);
  }
  #activate(tab: FakeTab) {
    if (tab.state === "discarded") {
      const { residency: _discarded, ...metadata } = tab.metadata;
      tab.metadata = {
        ...metadata,
        generation: ++this.#next,
        revision: 1,
        documentId: `document-${this.#next}`,
      };
      tab.loads++;
      tab.form = "";
    }
    tab.state = "live";
    if ([...this.tabs.values()].filter((entry) => entry.state === "live").length > 2)
      throw new Error("The two-live bound was violated.");
    return tab.metadata;
  }
  async mountTab(input: Input<"mountTab">) {
    if (this.mountError) throw this.mountError;
    const tab = this.#tab(input, "mountTab");
    if (input.presentationGeneration < tab.presentationGeneration)
      throw new PhoneBrowserError("not-actionable", "The presentation was superseded.");
    tab.presentationGeneration = input.presentationGeneration;
    // One page is shown at a time: the last one gives way.
    for (const other of this.tabs.values())
      if (input.interactive && other !== tab && other.mounted) {
        other.mounted = false;
        other.state = "retained";
        other.putAway = ++this.#putAways;
      }
    tab.mounted = input.interactive;
    if (this.#covered === input.tabId) this.#covered = null;
    const metadata = this.#activate(tab);
    this.#makeRoom();
    return metadata;
  }
  async unmountTab(input: Input<"unmountTab">) {
    this.#tab(input, "unmountTab").mounted = false;
  }
  async resizeTab(input: Input<"resizeTab">) {
    const tab = this.#document(input, "resizeTab");
    tab.metadata = {
      ...tab.metadata,
      revision: tab.metadata.revision + 1,
      geometryRevision: tab.metadata.geometryRevision + 1,
      width: input.width,
      height: input.height,
    };
    return tab.metadata;
  }
  async navigate(input: Input<"navigate">) {
    const tab = this.#document(input, "navigate");
    if (input.channelId && this.#channelClaims.get(input.channelId)?.sessionId !== input.sessionId)
      throw new PhoneBrowserError("forbidden", "The channel no longer holds this browser session.");
    if (input.kind === "reload")
      this.requests.push(tab.metadata.navigationError?.failedUrl ?? tab.metadata.url);
    if (input.kind === "go" && input.url) this.requests.push(input.url);
  }
  async respondDialog(input: Input<"respondDialog">) {
    this.#document(input, "respondDialog");
    if (input.channelId && this.#channelClaims.get(input.channelId)?.sessionId !== input.sessionId)
      throw new PhoneBrowserError("forbidden", "The channel no longer holds this browser session.");
    this.dialogsAnswered.push(input.dialogId);
  }
  async respondUpload(input: Input<"respondUpload">) {
    this.#document(input, "respondUpload");
    return [];
  }
  async attachAgent(input: Input<"attachAgent">) {
    this.#check(input, "attachAgent");
    this.actionAttachments.set(input.attachmentId, input);
  }
  async detachAgent(input: Input<"detachAgent">) {
    this.#check(input, "detachAgent");
    this.authorizations.delete(input.attachmentId);
    this.actionAttachments.delete(input.attachmentId);
    for (const [handle, pipe] of this.pipes)
      if (pipe.attachmentId === input.attachmentId) this.pipes.delete(handle);
  }
  async performAction(
    input: Input<"performAction">,
  ): ReturnType<PhoneBrowserNativePort["performAction"]> {
    this.#document(input, "performAction");
    if (this.actionGate) await this.actionGate();
    this.#document(input, "performAction-submit");
    const attachment = this.actionAttachments.get(input.attachmentId);
    if (
      !attachment ||
      attachment.channelId !== input.channelId ||
      attachment.actorToken !== input.actorToken ||
      attachment.sessionId !== input.sessionId
    )
      throw new PhoneBrowserError("forbidden", "The native action attachment is retired.");
    if (this.actionError) throw this.actionError;
    const action = input.request.action;
    this.submitted.push(action.type);
    switch (action.type) {
      case "dom.act":
        if (action.kind === "focus") return { type: action.type, outcome: "acted", trusted: false };
        throw new PhoneBrowserError(
          "unsupported-operation",
          "The fake DOM action is not implemented.",
        );
      case "text.insert":
        this.tabs.get(input.tabId)!.form += action.text;
        return { type: action.type };
      case "text.key":
        return { type: action.type };
      case "dom.snapshot":
        return { type: action.type, text: "Page snapshot" };
      case "page.capture":
        this.#direct(input.channelId, {
          type: "agent.result",
          attachmentId: input.attachmentId,
          requestId: input.requestId,
          result: {
            type: "page.capture",
            format: action.format,
            data: "AQ==",
            viewport: { width: 390, height: 760 },
            width: 390,
            height: 760,
          },
        });
        return { type: "delivered" };
      default:
        throw new PhoneBrowserError("unsupported-operation", "The fake action is not implemented.");
    }
  }
  async applyViewerInput(input: Input<"applyViewerInput">) {
    this.#document(input, "applyViewerInput");
  }
  async startMedia(input: Input<"startMedia">) {
    if (this.#tab(input, "startMedia").state !== "live")
      throw new PhoneBrowserError("target-suspended", "The native view is not live.");
    this.media.set(input.stream, input);
  }
  async stopMedia(input: Input<"stopMedia">) {
    this.#check(input, "stopMedia");
    this.media.delete(input.stream);
  }
  #queuePicture(channelId: string, tabId: string, byteLength: number): boolean {
    if (this.#pendingPicture || this.transportQueueBytes) return false;
    this.#pendingPicture = { channelId, tabId };
    this.transportQueueBytes = byteLength;
    if (!this.transportBlocked) this.drainTransport();
    return true;
  }
  drainTransport(): void {
    this.transportQueueBytes = 0;
    this.#pendingPicture = null;
  }
  async capturePreview(
    input: Input<"capturePreview">,
  ): Promise<{ base64: string; width: number; height: number } | { protected: true } | null> {
    this.#check(input, "capturePreview");
    const tab = this.tabs.get(input.surfaceId);
    if (
      !tab ||
      tab.state !== "live" ||
      (input.expectedGeneration !== undefined &&
        input.expectedGeneration !== tab.metadata.generation) ||
      (input.expectedUrl !== undefined && input.expectedUrl !== tab.metadata.url) ||
      (input.expectedDocumentId !== undefined &&
        input.expectedDocumentId !== tab.metadata.documentId)
    )
      return null;
    return { base64: "AQ==", width: 32, height: 16 };
  }
  async captureOnce(input: Input<"captureOnce">) {
    this.#document(input, "captureOnce");
    if (!this.#queuePicture(input.channelId, input.tabId, 1))
      throw new PhoneBrowserError("not-actionable", "The native picture transport is busy.");
    this.#direct(input.channelId, {
      type: "cdp.result",
      requestId: input.requestId,
      result: { data: "AQ==" },
    });
    return "artifact";
  }
  #direct(channelId: string, message: BrowserServerMessage): void {
    const attached = this.output.findLast(
      (entry) => entry.type === "browser.attached" && entry.channelId === channelId,
    );
    if (!attached || attached.type !== "browser.attached")
      throw new PhoneBrowserError("forbidden", "No native delivery route.");
    const { requestId: _requestId, initialPage: _initialPage, ...envelope } = attached;
    this.output.push(
      BrowserRelayToHostMessageSchema.parse({
        ...envelope,
        type: "browser.server-message",
        message,
      }),
    );
  }
  async authorizeCdp(input: Input<"authorizeCdp">) {
    this.#check(input, "authorizeCdp");
    const attachment = this.actionAttachments.get(input.attachmentId);
    if (attachment?.channelId !== input.channelId || attachment.actorToken !== input.actorToken)
      throw new PhoneBrowserError("forbidden", "No native attachment.");
    const attachmentId = attachment.attachmentId;
    this.authorizations.add(attachmentId);
    return { attachmentId, filesRoot: "/native/session-files" };
  }
  async openCdpPipe(input: Input<"openCdpPipe">) {
    this.#document(input, "openCdpPipe");
    if (!this.authorizations.has(input.attachmentId))
      throw new PhoneBrowserError("forbidden", "No CDP attachment.");
    const handle = `pipe-${++this.#next}`;
    this.pipes.set(handle, input);
    return handle;
  }
  async sendCdp(input: Input<"sendCdp">) {
    this.#document(input, "sendCdp");
    if (!this.pipes.has(input.pipeHandle))
      throw new PhoneBrowserError("forbidden", "Closed CDP pipe.");
    if (input.method === "Runtime.enable")
      await this.emit({
        type: "cdpEvent",
        epoch: input.epoch,
        pipeHandle: input.pipeHandle,
        method: "Runtime.executionContextCreated",
        params: {
          context: {
            id: 1,
            uniqueId: "native-context",
            origin: "https://example.com",
            name: "",
            auxData: { isDefault: true, frameId: "frame-1" },
          },
        },
      });
    if (input.method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "frame-1", url: "https://example.com" } } };
    return {};
  }
  async closeCdpPipe(input: Input<"closeCdpPipe">) {
    this.#check(input, "closeCdpPipe");
    this.pipes.delete(input.pipeHandle);
  }
  async releaseCdp(input: Input<"releaseCdp">) {
    this.#check(input, "releaseCdp");
    this.authorizations.delete(input.attachmentId);
  }
  async stageChunk(input: Input<"stageChunk">) {
    this.#check(input, "stageChunk");
    if (this.actionAttachments.get(input.attachmentId)?.sessionId !== input.sessionId)
      throw new PhoneBrowserError("forbidden", "The staging attachment ended.");
    return { fileId: input.fileId, complete: true };
  }
  async finishSessionFiles(input: Input<"finishSessionFiles">) {
    this.#check(input, "finishSessionFiles");
  }
  async cancelDownload(input: Input<"cancelDownload">) {
    this.#check(input, "cancelDownload");
  }
}
