import { voiceAccountReady, type ThreadAccessMode, type ThreadId } from "@opensteer/core";
import type { PersonShowMessage } from "@opensteer/protocol";
import { VoiceSessionIdSchema, type VoiceView } from "@opensteer/protocol/voice";
import {
  callPasswordsOffer,
  toolPresentation,
  type ActivityIcon,
} from "../host/agent-activity-model.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { tasksUnderWay } from "../host/assignment-presentation.js";
import { requestsWaitingOn } from "../host/waiting-requests.js";
import { createCodexVoiceProvider, type RealtimeVoiceProviderInput } from "./codex-provider.js";
import {
  VoiceStartError,
  voiceStartFailure,
  idleVoiceSnapshot,
  type VoiceAccount,
  type VoiceAsk,
  type VoiceCall,
  type VoiceCallEvent,
  type VoiceCallIdentity,
  type VoiceLevels,
  type VoiceMediaPort,
  type VoiceNotice,
  type VoiceNoticeKind,
  type VoiceProvider,
  type VoiceSnapshot,
} from "./contract.js";
import { WorkspaceControl, type WorkspacePort } from "./workspace.js";
import { voiceTimers, type VoiceTimer, type VoiceTimers } from "./timers.js";

type VoiceInventory = Pick<HostSnapshot, "environments" | "harnesses">;
export function voiceAccountEligible(snapshot: VoiceInventory, harnessInstanceId: string) {
  return voiceAccounts(snapshot).some((account) => account.harnessInstanceId === harnessInstanceId);
}
function voiceAccounts(
  snapshot: VoiceInventory,
  accessMode?: ThreadAccessMode,
): readonly VoiceAccount[] {
  return snapshot.environments.flatMap((environment) => {
    if (!environment.connected || !environment.can.executeTasks || environment.agentsStoppedSince)
      return [];
    return environment.harnessCatalogs
      .filter((catalog) => {
        const driver = environment.harnessDrivers.find(
          (entry) => entry.driverKind === catalog.driverKind,
        );
        return (
          driver &&
          driver.readiness !== "unavailable" &&
          (!accessMode || driver.accessModes.includes(accessMode)) &&
          voiceAccountReady(catalog, driver) &&
          snapshot.harnesses.some(
            (harness) =>
              harness.id === catalog.harnessInstanceId &&
              harness.environmentId === environment.id &&
              harness.driverKind === catalog.driverKind &&
              harness.enabled,
          )
        );
      })
      .map((catalog) => ({
        environmentId: environment.id,
        harnessInstanceId: catalog.harnessInstanceId,
      }));
  });
}

type VoiceHistory = Pick<HostSnapshot, "voiceThreadId" | "personalSettings">;

export function isVoiceThread(snapshot: VoiceHistory, id: string): boolean {
  return voiceHistoryMode(snapshot, id) !== null;
}

export function voiceHistoryMode(snapshot: VoiceHistory, threadId: string) {
  if (snapshot.voiceThreadId === threadId)
    return removedConversation(snapshot) ? "removed" : "current";
  return snapshot.personalSettings?.voiceHistories?.some(({ id }) => id === threadId)
    ? "previous"
    : null;
}

export function earlierCallsLabel(createdAt: string) {
  return `Calls from ${new Date(createdAt).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })}`;
}

function removedConversation(snapshot: VoiceHistory) {
  return snapshot.personalSettings?.voiceHistories?.find(
    ({ id, removed }) => removed && id === snapshot.voiceThreadId,
  );
}

function preferredAccount(snapshot: VoiceInventory, eligible: readonly VoiceAccount[]) {
  // A conversation stays on the computer that starts it. Prefer Home over
  // an incidentally first, possibly temporary, computer.
  const home = snapshot.environments.find(({ kind }) => kind === "main");
  return eligible.find(({ environmentId }) => environmentId === home?.id) ?? eligible[0] ?? null;
}

/** Offline, signed out and stopped computers can return. Only removal offers a fresh start. */
export function voiceRecovery(snapshot: HostSnapshot) {
  const previous = removedConversation(snapshot);
  if (!previous) return null;
  const account = preferredAccount(snapshot, voiceAccounts(snapshot, "approval-required"));
  const computer = snapshot.environments.find(({ id }) => id === account?.environmentId);
  const harness = snapshot.harnesses.find(({ id }) => id === account?.harnessInstanceId);
  return {
    previousThreadId: previous.id,
    account:
      account && computer && harness
        ? { ...account, label: `${harness.name} on ${computer.name}` }
        : null,
  };
}

function historyComputer(snapshot: VoiceHistory) {
  return snapshot.personalSettings?.voiceHistories?.find(
    ({ id, removed }) => !removed && id === snapshot.voiceThreadId,
  )?.environmentId;
}

export function voiceAccount(snapshot: HostSnapshot): VoiceAccount | null {
  if (removedConversation(snapshot)) return null;
  const selection = snapshot.threads.find((thread) => thread.id === snapshot.voiceThreadId);
  const eligible = voiceAccounts(
    snapshot,
    selection?.accessMode ??
      (snapshot.voiceThreadId ? undefined : snapshot.executionPreferences.accessMode),
  );
  if (!selection) {
    const computer = historyComputer(snapshot);
    return computer
      ? (eligible.find(({ environmentId }) => environmentId === computer) ?? null)
      : preferredAccount(snapshot, eligible);
  }
  return (
    eligible.find(
      (account) =>
        account.environmentId === selection.environmentId &&
        account.harnessInstanceId === selection.harnessInstanceId,
    ) ??
    eligible.find((account) => account.environmentId === selection.environmentId) ??
    null
  );
}

function workspaceIssue(snapshot: HostSnapshot): VoiceNotice | null {
  if (!snapshot.voiceThreadId || removedConversation(snapshot)) return null;
  const thread = snapshot.threads.find(({ id }) => id === snapshot.voiceThreadId);
  const computer = thread?.environmentId ?? historyComputer(snapshot);
  const offline = snapshot.environments.find(
    (env) =>
      (!computer || env.id === computer) &&
      !env.connected &&
      (env.managedWorkspace || env.can.wakeWorkspace),
  );
  if (!offline) return null;
  // On another device the hidden Voice Thread may not have been opened yet.
  // Only name a computer when this conversation is known to belong to it.
  if (!computer) return notice("check-history");
  const unavailable = notice("workspace-offline");
  if (offline.kind !== "main") return unavailable;
  return {
    ...unavailable,
    message:
      "Your Cloud Computer is offline. Open Settings → Account → Opensteer Cloud Computer and choose Wake computer or Start computer, then try Voice again.",
  };
}

/** The inventories an account is looked up in, each read complete for this viewer. */
const accountResources = ["environment", "harness-catalog", "harness"] as const;

function holdsAccount(snapshot: HostSnapshot, account: VoiceAccount): boolean {
  return voiceAccounts(snapshot).some(
    ({ environmentId, harnessInstanceId }) =>
      environmentId === account.environmentId && harnessInstanceId === account.harnessInstanceId,
  );
}

const noticeCopy: Record<VoiceNoticeKind, string> = {
  "permission-denied": "Allow microphone access to talk to Opensteer.",
  "microphone-unavailable": "No microphone is available.",
  "insecure-context":
    "Voice needs a secure connection. Open Opensteer over https or on this computer.",
  "no-account": "Voice needs an audio-capable AI account. For Codex, sign in with ChatGPT.",
  "workspace-offline":
    "Linux is offline. Check agent access in Devices. If Linux is stopped, choose Settings → Account → Opensteer Cloud Computer → Start Linux, then try Voice again.",
  "check-history": "Open Voice history to check the computer and AI account for this conversation.",
  "computer-removed": "The computer used for Voice was removed. Open Voice history to start fresh.",
  unconfirmed: "Request unconfirmed",
  "update-computer": "Update Opensteer on that computer to use voice.",
  "update-engine": "Update the AI engine on that computer to use voice.",
  configuration: "Choose an available model and access mode in Voice history.",
  busy: "Opensteer is finishing the previous reply. Try again shortly.",
  refused: "The AI account couldn’t start the call. Check that it has voice access.",
  "connection-failed": "Couldn't connect the voice call. Try again.",
  // Another device's call, the computer losing it or the two-hour cap: the Host says only that it ended.
  ended: "The voice call ended.",
  idle: "Voice turned off after 10 minutes of quiet.",
  "connection-lost": "Voice disconnected.",
};
function notice(kind: VoiceNoticeKind): VoiceNotice {
  return {
    kind,
    message: noticeCopy[kind],
    action: kind === "permission-denied" ? "open-settings" : null,
  };
}

/** How long the orb keeps working after the person speaks, before the agent shows any step. */
const heardWorkingMs = 8_000;
/** Bridges the gap between one tool finishing and the next starting. */
const stepGapMs = 1_500;
const viewDebounceMs = 250;

export interface VoiceControllerInput extends VoiceTimers, WorkspacePort {
  readonly hostClient: HostClient;
  readonly media: VoiceMediaPort | null;
  readonly createId: () => string;
  readonly authorize?: (account: VoiceAccount) => Promise<boolean>;
  readonly onStart?: () => void | Promise<void>;
  /** Semantic provider seam, also usable by offline implementations and tests. */
  readonly createProvider?: (input: RealtimeVoiceProviderInput) => VoiceProvider;
}

interface VoiceSession {
  readonly id: string;
  readonly abort: AbortController;
  readonly baseline: HostSnapshot;

  account: VoiceAccount | null;
  call: VoiceCall | null;
  workspace: WorkspaceControl | null;
  waiting: HostSnapshot["waitingRequests"];
  releaseThread: (() => void) | null;
  speech: "started" | "hearing" | null;
  speaking: boolean;
  /** The person just finished speaking and the agent has not shown a step yet. */
  heardTimer: VoiceTimer | null;
  /** Earlier work can keep the agent busy without confirming this request. */
  announcement: { readonly turnId: string; timer: VoiceTimer | null } | null;
  /** The agent has a step in flight, or finished one moments ago. */
  stepping: boolean;
  stepTimer: VoiceTimer | null;
  activity: ActivityIcon | null;
  idleTimer: VoiceTimer | null;
  view: { key: string; view: VoiceView } | null;
  viewSent: string | null;
  viewSending: boolean;
  viewTimer: VoiceTimer | null;
}

/** One per app runtime; meters bypass the React snapshot subscription. */
export class VoiceController {
  readonly #input: VoiceControllerInput;
  readonly #timers;
  readonly #listeners = new Set<() => void>();
  readonly #levels = new Set<(level: VoiceLevels) => void>();
  readonly #metering = new Set<(active: boolean) => void>();
  readonly #shown = new Set<() => void>();
  readonly #unsubscribe: () => void;
  #session: VoiceSession | null = null;
  #disposed = false;
  #snapshot: VoiceSnapshot;

  constructor(input: VoiceControllerInput) {
    this.#input = input;
    this.#timers = voiceTimers(input);
    this.#snapshot = {
      ...idleVoiceSnapshot,
      ...this.#availability(input.hostClient.getSnapshot()),
    };
    this.#unsubscribe = input.hostClient.subscribe(() => this.#hostChanged());
  }

  getSnapshot = (): VoiceSnapshot => this.#snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  subscribeLevel = (listener: (levels: VoiceLevels) => void): (() => void) => {
    const wasEmpty = this.#levels.size === 0;
    this.#levels.add(listener);
    if (wasEmpty && this.#levels.size > 0) this.#notifyMetering(true);
    return () => {
      if (!this.#levels.delete(listener)) return;
      if (this.#levels.size === 0) this.#notifyMetering(false);
    };
  };
  #subscribeMetering = (setActive: (active: boolean) => void): (() => void) => {
    this.#metering.add(setActive);
    setActive(this.#levels.size > 0);
    return () => {
      this.#metering.delete(setActive);
    };
  };
  #notifyMetering(active: boolean): void {
    for (const notify of this.#metering) notify(active);
  }
  /** Fires each time the call's agent changed the screen, for a moment of acknowledgement. */
  subscribeShown = (listener: () => void): (() => void) => {
    this.#shown.add(listener);
    return () => {
      this.#shown.delete(listener);
    };
  };

  /** The live call's Thread and Run, or null when none is connected. */
  call(): VoiceCallIdentity | null {
    return this.#session?.call?.identity ?? null;
  }

  /** Platforms call this after acting on a `host.show`; only the live call's own counts. */
  showed(message: PersonShowMessage): void {
    const call = this.call();
    if (!call || call.runId !== message.runId || call.threadId !== message.threadId) return;
    for (const listener of this.#shown) listener();
  }

  start(): Promise<void> {
    return this.#start();
  }

  startFresh(previousThreadId: ThreadId, account: VoiceAccount): Promise<void> {
    return this.#start({ previousThreadId, account });
  }

  async #start(fresh?: { previousThreadId: ThreadId; account: VoiceAccount }): Promise<void> {
    if (this.#disposed || this.#session) return;
    this.dismissNotice();
    const baseline = this.#input.hostClient.getSnapshot();
    const media = this.#input.media;
    if (!media || !baseline.voiceAvailable) {
      this.#publish({ notice: notice(!media ? "microphone-unavailable" : "update-computer") });
      return;
    }
    const session: VoiceSession = {
      id: VoiceSessionIdSchema.parse(this.#input.createId()),
      abort: new AbortController(),
      baseline,
      account: null,
      call: null,
      workspace: null,
      waiting: baseline.waitingRequests,
      releaseThread: null,
      speech: null,
      speaking: false,
      heardTimer: null,
      announcement: null,
      stepping: false,
      stepTimer: null,
      activity: null,
      idleTimer: null,
      view: null,
      viewSent: null,
      viewSending: false,
      viewTimer: null,
    };
    this.#session = session;
    this.#publish({
      phase: "connecting",
      muted: false,
      heard: null,
      spoken: null,
      since: null,
      activity: null,
      tasks: 0,
      ask: null,
    });
    try {
      // The shell and its always-present Voice button can land before the first
      // account and settings reads. Only wait for the parts still missing.
      const missing = [...accountResources, "settings" as const].filter(
        (kind) => !baseline.loadedResources.includes(kind),
      );
      if (missing.length) {
        await this.#input.hostClient.refresh({ resources: missing });
        if (this.#session !== session) return;
      }
      const snapshot = this.#input.hostClient.getSnapshot();
      const recovery = voiceRecovery(snapshot);
      if (
        fresh &&
        (fresh.previousThreadId !== recovery?.previousThreadId ||
          fresh.account.environmentId !== recovery.account?.environmentId ||
          fresh.account.harnessInstanceId !== recovery.account.harnessInstanceId)
      ) {
        await this.#end(session, "configuration");
        return;
      }
      const account = fresh ? recovery?.account : voiceAccount(snapshot);
      if (!account) {
        await this.#end(session, recovery ? "computer-removed" : "no-account");
        return;
      }
      if (this.#input.authorize && !(await this.#input.authorize(account))) {
        await this.#end(session);
        return;
      }
      if (this.#session !== session) return;
      await this.#input.onStart?.();
      if (this.#session !== session) return;
      const result = await this.#open(account, fresh?.previousThreadId);
      if (this.#session !== session) return;
      if (!result?.ok) {
        await this.#end(session, voiceStartFailure(result?.error?.reason));
        return;
      }
      const opened = result.data;
      if (
        opened.harnessInstanceId !== account.harnessInstanceId &&
        this.#input.authorize &&
        !(await this.#input.authorize(opened))
      ) {
        await this.#end(session);
        return;
      }
      if (this.#session !== session) return;
      // A concurrent change to Voice settings can select a different engine.
      // Resolve the actual account before granting it microphone access.
      const selected = () =>
        this.#input.hostClient
          .getSnapshot()
          .harnesses.find(
            (harness) =>
              harness.id === opened.harnessInstanceId &&
              harness.environmentId === opened.environmentId &&
              harness.enabled,
          );
      let harness = selected();
      if (!harness) {
        await this.#input.hostClient.refresh({ resources: [...accountResources] });
        if (this.#session !== session) return;
        harness = selected();
        if (!harness) {
          await this.#end(session, "no-account");
          return;
        }
      }
      session.account = opened;
      const provider = (this.#input.createProvider ?? createCodexVoiceProvider)({
        ...this.#input,
        driverKind: harness.driverKind,
        environmentId: opened.environmentId,
        harnessInstanceId: opened.harnessInstanceId,
        rpc: this.#input.hostClient.rpc,
        origin: this.#input.hostClient.messageOrigin?.(),
        workspace: this.#input.hostClient.workspaceAvailable,
        media,
        subscribeMetering: this.#subscribeMetering,
        createId: () => session.id,
      });
      const call = await provider.open({
        signal: session.abort.signal,
        startMuted: true,
        onEvent: (event) => this.#receive(session, event),
      });
      if (this.#session !== session) {
        void call.close().catch(() => {});
        return;
      }
      session.call = call;
      media.keepAwake?.(true);

      const client = this.#input.hostClient;
      const release = client.observeThread(call.identity.threadId);
      const unsubscribe = client.getThreadTranscript(call.identity.threadId)?.subscribe(() => {
        if (this.#session === session) {
          this.#readActivity(session);
          this.#readWork(session, client.getSnapshot());
        }
      });
      const workspace = new WorkspaceControl(this.#input, client, call.identity);
      session.workspace = workspace;
      const unbind = client.bindWorkspace?.(session.id, async (request, signal) => {
        const result = await workspace.handle(request, signal);
        if (this.#session === session && !signal.aborted && result.status === "changed")
          for (const listener of this.#shown) listener();
        return result;
      });
      session.releaseThread = () => {
        unbind?.();
        unsubscribe?.();
        release();
      };
      // The person can mute while connecting. Apply the latest choice only once
      // the call can also answer a request about this screen.
      call.setMuted(this.#snapshot.muted);
      this.#publish({ since: this.#timers.now() });
      this.#touch(session);
      this.#readActivity(session);
      this.#readWork(session, this.#input.hostClient.getSnapshot());
      this.#settlePhase(session);
      this.refreshContext(true);
    } catch (error) {
      if (this.#session === session)
        await this.#end(
          session,
          error instanceof VoiceStartError ? error.failure : "connection-failed",
        );
    }
  }

  stop(): Promise<void> {
    return this.#session ? this.#end(this.#session) : Promise.resolve();
  }

  /** The person's Voice Thread, created the first time anyone needs it. */
  async openThread(): Promise<string | null> {
    const known = this.#input.hostClient.getSnapshot().voiceThreadId;
    if (known) return known;
    const result = await this.#open();
    return result?.ok ? result.data.threadId : null;
  }

  /** The Host names the Thread's own account, which may not be the one this client would pick. */
  async #open(
    account = voiceAccount(this.#input.hostClient.getSnapshot()),
    replaceThreadId?: ThreadId,
  ) {
    const host = this.#input.hostClient;
    const snapshot = host.getSnapshot();
    if (!account) return null;
    return host.rpc["voice.open"]({
      environmentId: account.environmentId,
      harnessInstanceId: account.harnessInstanceId,
      ...(replaceThreadId
        ? { replaceThreadId, accessMode: "approval-required" as const }
        : { accessMode: snapshot.executionPreferences.accessMode }),
    });
  }
  setMuted(muted: boolean): void {
    if (!this.#session) return;
    this.#session.call?.setMuted(muted);
    this.#publish({ muted });
  }
  dismissNotice(): void {
    const session = this.#session;
    if (session?.announcement) {
      this.#timers.clear(session.announcement.timer);
      session.announcement = null;
    }
    if (this.#snapshot.notice) this.#publish({ notice: null });
  }
  openMicrophoneSettings(): void {
    this.#input.media?.openMicrophoneSettings?.();
  }
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    void this.stop();
    this.#unsubscribe();
    this.#listeners.clear();
    this.#levels.clear();
    this.#shown.clear();
  }

  /**
   * Platforms call this after what is on screen changes. Changes within a
   * moment coalesce, and only a view that differs from the last one the call
   * accepted is sent.
   */
  refreshContext(immediate = false): void {
    const session = this.#session;
    if (!session?.call) return;
    if (!immediate) {
      session.workspace?.refresh();
      this.#scheduleView(session);
      return;
    }
    this.#timers.clear(session.viewTimer);
    session.viewTimer = null;
    const orientation = session.workspace?.orientation() ?? { threadId: null, tabId: null };
    const { threadId, tabId } = orientation;
    const view = this.#input.hostClient.workspaceAvailable ? orientation : { threadId, tabId };
    session.view = { key: JSON.stringify(view), view };
    this.#sendView(session);
  }

  #scheduleView(session: VoiceSession, delay = viewDebounceMs) {
    session.viewTimer ??= this.#timers.set(() => {
      session.viewTimer = null;
      if (this.#session === session) this.refreshContext(true);
    }, delay);
  }

  #sendView(session: VoiceSession): void {
    const call = session.call;
    const desired = session.view;
    if (!call || session.viewSending || session.viewTimer !== null) return;
    if (!desired || desired.key === session.viewSent) return;
    session.viewSending = true;
    call.view(desired.view).then(
      () => {
        session.viewSending = false;
        session.viewSent = desired.key;
        if (this.#session === session) this.#sendView(session);
      },
      (error: unknown) => {
        session.viewSending = false;
        // A refusal already ended the call; an unknown outcome is sent again shortly.
        if (this.#session !== session || error instanceof VoiceStartError) return;
        this.#scheduleView(session, 2_000);
      },
    );
  }

  #availabilityCache:
    | {
        inventory: VoiceInventory;
        threads: HostSnapshot["threads"];
        threadId: HostSnapshot["voiceThreadId"];
        selection: HostSnapshot["threads"][number] | undefined;
        histories: NonNullable<HostSnapshot["personalSettings"]>["voiceHistories"];
        accessMode: HostSnapshot["executionPreferences"]["accessMode"];
        result: { available: boolean; workspaceHint: string | null };
      }
    | undefined;

  #availability(snapshot: HostSnapshot) {
    if (!snapshot.voiceAvailable || !this.#input.media) {
      this.#availabilityCache = undefined;
      return { available: false, workspaceHint: null };
    }
    const { threads, voiceThreadId: threadId, environments, harnesses } = snapshot;
    const histories = snapshot.personalSettings?.voiceHistories;
    const accessMode = snapshot.executionPreferences.accessMode;
    const previous = this.#availabilityCache;
    const selection =
      previous && previous.threads === threads && previous.threadId === threadId
        ? previous.selection
        : threadId
          ? threads.find((thread) => thread.id === threadId)
          : undefined;
    if (
      previous &&
      previous.inventory.environments === environments &&
      previous.inventory.harnesses === harnesses &&
      previous.threadId === threadId &&
      previous.histories === histories &&
      previous.accessMode === accessMode &&
      previous.selection?.environmentId === selection?.environmentId &&
      previous.selection?.harnessInstanceId === selection?.harnessInstanceId &&
      previous.selection?.accessMode === selection?.accessMode
    ) {
      previous.threads = threads;
      previous.selection = selection;
      return previous.result;
    }
    const available = voiceAccount(snapshot) !== null;
    const issue = available ? null : workspaceIssue(snapshot);
    const result = {
      available,
      workspaceHint: issue?.kind === "workspace-offline" ? issue.message : null,
    };
    this.#availabilityCache = {
      inventory: { environments, harnesses },
      threads,
      threadId,
      selection,
      histories,
      accessMode,
      result,
    };
    return result;
  }
  #publish(patch: Partial<VoiceSnapshot>): void {
    if (
      Object.entries(patch).every(
        ([key, value]) => this.#snapshot[key as keyof VoiceSnapshot] === value,
      )
    )
      return;
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
  #hostChanged(): void {
    const snapshot = this.#input.hostClient.getSnapshot();
    const availability = this.#availability(snapshot);
    const kind = this.#snapshot.notice?.kind;
    const stale =
      (kind === "workspace-offline" && !availability.workspaceHint) ||
      (kind === "check-history" && workspaceIssue(snapshot)?.kind !== kind);
    this.#publish({ ...availability, ...(stale ? { notice: null } : {}) });
    const session = this.#session;
    if (!session) return;
    // Only what is known ends a call. While the client reads its viewer again (a new history,
    // a reconnect) the viewer and its accounts are unknown, not gone.
    const viewerKnown = snapshot.user !== null;
    if (
      snapshot.session === "authentication-required" ||
      (viewerKnown &&
        (snapshot.deploymentId !== session.baseline.deploymentId ||
          snapshot.user?.id !== session.baseline.user?.id ||
          snapshot.session !== "authenticated" ||
          !snapshot.voiceAvailable)) ||
      (viewerKnown &&
        session.account !== null &&
        accountResources.every((kind) => snapshot.loadedResources.includes(kind)) &&
        !holdsAccount(snapshot, session.account))
    ) {
      void this.#end(session);
      return;
    }
    if (!viewerKnown) return;
    if (session.waiting !== snapshot.waitingRequests) {
      session.waiting = snapshot.waitingRequests;
      if (session.call && this.#input.hostClient.workspaceAvailable) this.#scheduleView(session);
    }
    this.#readActivity(session);
    this.#readWork(session, snapshot);
  }

  /** What rides on the call bar: the work under way, and what it needs from the person. */
  #readWork(session: VoiceSession, snapshot: HostSnapshot): void {
    const threadId = session.call?.identity.threadId;
    if (!threadId) return;
    // Voice hands work to top-level tasks, which no parent link ties back to it: its open
    // delegations do, read while the call observes its Thread.
    const tasks = tasksUnderWay(threadId, snapshot.assignments).length;
    const ask = this.#ask(snapshot, threadId);
    const held = this.#snapshot.ask;
    // The Host changes many times a second; only a different ask redraws the bar.
    this.#publish({ tasks, ask: JSON.stringify(ask) === JSON.stringify(held) ? held : ask });
  }

  #ask(snapshot: HostSnapshot, threadId: string): VoiceAsk | null {
    const waiting = requestsWaitingOn(snapshot.waitingRequests, threadId);
    const first = waiting[0];
    if (first) {
      const held = this.#snapshot.ask;
      // The person is answering the one on screen: another arriving doesn't replace it.
      const shown =
        held?.kind === "request" && waiting.some(({ request }) => request.id === held.requestId)
          ? held.requestId
          : first.request.id;
      return { kind: "request", requestId: shown, others: waiting.length - 1 };
    }
    const offer = callPasswordsOffer(
      this.#input.hostClient.getThreadTranscript(threadId)?.getSnapshot().entries ?? [],
    );
    return offer ? { kind: "passwords", offer } : null;
  }

  /**
   * Reads the agent's live step from its Thread: the running tool's
   * glyph, held across the short gaps between steps so the orb does not
   * flicker. Scans from the newest entry, so a long call stays cheap.
   */
  #readActivity(session: VoiceSession): void {
    const identity = session.call?.identity;
    if (!identity) return;
    const entries =
      this.#input.hostClient.getThreadTranscript(identity.threadId)?.getSnapshot().entries ?? [];
    let running: ActivityIcon | null = null;
    let busy = false;
    for (let index = entries.length - 1; index >= Math.max(0, entries.length - 24); index -= 1) {
      const entry = entries[index]!;
      if (!("runId" in entry) || entry.runId !== identity.runId) continue;
      if (entry.kind === "tool" && entry.state === "running") {
        running = toolPresentation(entry).icon;
        busy = true;
        break;
      }
      if (
        (entry.kind === "reasoning" && entry.state === "streaming") ||
        (entry.kind === "message" && entry.messageKind === "assistant" && entry.streaming === true)
      )
        busy = true;
    }
    if (busy) {
      this.#timers.clear(session.stepTimer);
      session.stepTimer = null;
      session.stepping = true;
      this.#timers.clear(session.heardTimer);
      session.heardTimer = null;
      if (running) session.activity = running;
    } else if (session.stepping && session.stepTimer === null) {
      session.stepTimer = this.#timers.set(() => {
        session.stepTimer = null;
        session.stepping = false;
        session.activity = null;
        this.#settlePhase(session);
      }, stepGapMs);
    }
    this.#settlePhase(session);
  }

  #settlePhase(session: VoiceSession): void {
    if (this.#session !== session || !session.call) return;
    const pending = session.announcement;
    if (pending) {
      if (session.stepping || session.speaking || session.speech) {
        this.#timers.clear(pending.timer);
        pending.timer = null;
      } else {
        // Give a hands-free caller one quiet warning. Never repeat the command.
        pending.timer ??= this.#timers.set(() => {
          if (this.#session !== session || session.announcement !== pending) return;
          session.announcement = null;
          void session.call
            ?.say(`delivery:${pending.turnId}`, "I couldn't confirm delivery of that request.")
            .catch(() => {});
        }, heardWorkingMs);
      }
    }
    const phase =
      session.speech === "hearing"
        ? "hearing"
        : session.speaking
          ? "speaking"
          : session.stepping || session.heardTimer !== null
            ? "thinking"
            : "listening";
    this.#publish({ phase, activity: phase === "thinking" ? session.activity : null });
  }

  #touch(session: VoiceSession): void {
    this.#timers.clear(session.idleTimer);
    session.idleTimer = this.#timers.set(() => {
      void this.#end(session, "idle");
    }, 600_000);
  }
  #receive(session: VoiceSession, event: VoiceCallEvent): void {
    if (this.#session !== session) return;
    switch (event.type) {
      case "level":
        for (const listener of this.#levels) listener({ input: event.input, output: event.output });
        break;
      case "speech-started":
        this.dismissNotice();
        // A handoff can precede the first words. Save their context without
        // leaving the orb in “hearing” if no caption ever follows.
        if (session.speech !== "hearing") {
          session.workspace?.speechBegan();
          session.speech = "started";
        }
        break;
      case "hearing":
        this.dismissNotice();
        if (!session.speech) session.workspace?.speechBegan();
        this.#touch(session);
        session.speech = "hearing";
        this.#publish({ heard: event.text });
        this.#settlePhase(session);
        break;
      case "heard":
        this.dismissNotice();
        if (!session.speech) session.workspace?.speechBegan();
        this.#touch(session);
        session.speech = null;
        this.#publish({ heard: event.text });
        if (event.text.trim() && !session.stepping) {
          this.#timers.clear(session.heardTimer);
          session.heardTimer = this.#timers.set(() => {
            session.heardTimer = null;
            this.#settlePhase(session);
          }, heardWorkingMs);
        }
        this.#settlePhase(session);
        break;
      case "delivery":
        if (event.confirmed) this.dismissNotice();
        else if (this.#snapshot.notice?.kind !== "unconfirmed") {
          session.announcement = { turnId: event.turnId, timer: null };
          this.#publish({ notice: notice("unconfirmed") });
          this.#settlePhase(session);
        }
        break;
      case "speaking":
        this.#timers.clear(session.heardTimer);
        session.heardTimer = null;
        session.speaking = true;
        this.#publish({ spoken: event.text });
        this.#settlePhase(session);
        break;
      case "spoke":
        session.speaking = false;
        this.#settlePhase(session);
        break;
      case "closed":
        void this.#end(
          session,
          event.reason === "stopped"
            ? undefined
            : event.reason === "replaced"
              ? "ended"
              : "connection-lost",
        );
        break;
    }
  }

  #end(session: VoiceSession, reason?: VoiceNoticeKind): Promise<void> {
    if (this.#session !== session) return Promise.resolve();
    const issue =
      reason === "no-account" ? workspaceIssue(this.#input.hostClient.getSnapshot()) : null;
    this.#session = null;
    session.abort.abort();
    session.releaseThread?.();
    for (const timer of [
      session.idleTimer,
      session.viewTimer,
      session.heardTimer,
      session.announcement?.timer ?? null,
      session.stepTimer,
    ])
      this.#timers.clear(timer);
    this.#input.media?.keepAwake?.(false);
    this.#publish({
      phase: "idle",
      since: null,
      muted: false,
      heard: null,
      spoken: null,
      activity: null,
      tasks: 0,
      ask: null,
      notice: issue ?? (reason ? notice(reason) : null),
    });
    for (const listener of this.#levels) listener({ input: 0, output: 0 });
    return session.call?.close().catch(() => {}) ?? Promise.resolve();
  }
}
