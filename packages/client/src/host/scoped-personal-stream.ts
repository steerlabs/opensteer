import { apiVersionForHost } from "@opensteer/deployment-authority";
import { taskWorkIsIdle, utf8ByteLength, type AuthSessionId } from "@opensteer/core";
import {
  readScopedHostMessage,
  ScopedHostMessageSchema,
  personalHostFrameMaxBytes,
  PersonalResumeCursorSchema,
  PersonalDetailSnapshotSchema,
  PersonalShellSnapshotSchema,
  type PersonalResumeCursor,
  type PersonalScope,
  type ScopedClientMessage,
  type ScopedHostMessage,
} from "@opensteer/protocol/personal-sync";
import type { TranscriptItem } from "@opensteer/protocol/transcript";
import type {
  PersonalResourceKind,
  PersonalResourceRevisions,
} from "@opensteer/protocol/resources";
import { ItemTextStore, liveFrameKey } from "./item-text-store.js";
import { PersonalShellStore } from "./personal-shell-store.js";
import {
  personalCacheFormat,
  preparePersonalCheckpoint,
  type CheckpointQuietGate,
  type PersonalCacheScope,
  type PersonalStreamCache,
  type PersonalStreamCheckpoint,
} from "./personal-stream-cache.js";
import { SavedDeviceTabsSchema, withoutHome, type SavedDeviceTabs } from "./device-tabs.js";
import {
  finalizedItemText,
  ThreadTranscriptStore,
  type TranscriptState,
} from "./thread-transcript-store.js";

type DetailScope = Exclude<PersonalScope, { kind: "shell" }>;
type DetailId = Extract<ScopedClientMessage, { type: "client.live.resync" }>["subscriptionId"];
type Subscribe = Extract<ScopedClientMessage, { type: "client.subscribe" }>;
type Live = Extract<ScopedHostMessage, { type: "host.live" }>;
/** A frame as the stream handles it: `host.text` resolves to the `host.live` its handle names. */
type Frame = Exclude<ScopedHostMessage, { type: "host.text" }>;
type LiveIdentity = Omit<Live, "update">;
/** More than the Host keeps per socket (64 streams in each of four detail slots). */
const maxLiveHandles = 512;
export type ScopedPersonalIdentity = Pick<
  PersonalResumeCursor,
  "deploymentId" | "epoch" | "viewerId"
>;
const detailIds = ["detail:0", "detail:1", "detail:2", "detail:3"] as const;
const shellScope = { kind: "shell" } as const;

export function scopeKey(scope: PersonalScope): PersonalResumeCursor["scopeKey"] {
  if (scope.kind === "shell") return "shell";
  return scope.kind === "thread" ? `thread:${scope.threadId}` : `node:${scope.nodeId}`;
}

export interface ObservedDetail {
  readonly scope: DetailScope;
  readonly transcript: ThreadTranscriptStore;
  readonly text: ItemTextStore;
  observers: number;
  slot?: DetailId | undefined;
  /**
   * Cuts the scope again from the Host at the live tail: what it holds can no longer be extended
   * (the Host's history moved to a new epoch). Nothing while it is not subscribed.
   */
  recut(): void;
  /** Current confirmed deployment/viewer/epoch identity, if attached and synchronized. */
  identity(): ScopedPersonalIdentity | undefined;
  controller?: AbortController | undefined;
  held?: Map<string, Live> | undefined;
  heldBytes: number;
  /** Live bytes received since this scope last acknowledged anything. */
  liveBytes: number;
  revision: number;
  /** Counts subscriptions; a checkpoint taken under an earlier one is not written. */
  subscriptions: number;
  /** A selected scope can share its pending read with the socket's attach. */
  saved?: "read" | { read: Promise<void>; timer?: ReturnType<typeof setTimeout> | null };
  /**
   * A saved cut whose task the current shell did not list: it only supplies the resume cursor, and
   * is installed once the Host's first reply on `generation` confirms the scope.
   */
  unconfirmed?: { readonly saved: DetailCheckpoint; generation: number };
}

/** The session's resource reads: what it watches, and the revisions the Host says changed. */
export interface PersonalResourcePort {
  interests(): { interests: PersonalResourceKind[]; installed: PersonalResourceRevisions };
  /** `reply`: the Host's answer to this client's attach or watch, not a live push. */
  changed(revisions: PersonalResourceRevisions, reply?: boolean): void;
}

/** The open tabs, for a device that keeps its own copy of them (`SavedDeviceTabs`). */
export interface PersonalTabsPort {
  /** Null while there is nothing yet to keep. */
  saved(): SavedDeviceTabs | null;
  restore(saved: SavedDeviceTabs): void;
}

type Identity = ScopedPersonalIdentity;
type Dirty = { readonly detail: ObservedDetail; readonly state: TranscriptState } | undefined;
type DetailCheckpoint = {
  readonly cursor: PersonalResumeCursor;
  readonly state: import("zod").infer<typeof PersonalDetailSnapshotSchema>;
};
type ShellCandidate = {
  readonly identity: Identity;
  readonly sessionId: AuthSessionId;
  readonly shell: {
    readonly cursor: PersonalResumeCursor;
    readonly state: import("zod").infer<typeof PersonalShellSnapshotSchema>;
  };
  readonly details: ReadonlyMap<string, DetailCheckpoint>;
  readonly tabs?: TabsRead | undefined;
};
/** What was saved of the tabs, if anything was. A read that failed is no answer: it is undefined. */
type TabsRead = { readonly saved: SavedDeviceTabs | null };

/** How long a subscription, or the socket's attach, waits for saved state before going without. */
export const savedStartWaitMs = 150;

export type SavedStartPolicy = "after-confirmation" | "immediate";

/** Saved checkpoints are written together, at most this often, in idle time. */
const checkpointIntervalMs = 2_000;

/** Inactive scopes kept in memory, most recently shown first, beyond the subscribed ones. */
const retainedDetails = 8;
/**
 * What those kept scopes may hold in inline text (UTF-16 code units, about 2 bytes each) past the
 * two most recent, which are always kept so going back and forth between tasks stays instant.
 */
const retainedTextBudget = 16 * 1024 * 1024;

/** The Host pauses a scope after 256 KiB of unacknowledged live text; ack well before that. */
const liveAckBytes = 32 * 1024;

function bytes(value: unknown) {
  return utf8ByteLength(JSON.stringify(value));
}

export class ScopedPersonalStream {
  readonly shell = new PersonalShellStore();
  readonly #resources: PersonalResourcePort | undefined;
  readonly #details = new Map<string, ObservedDetail>();
  readonly #slots = new Map<DetailId, ObservedDetail>();
  readonly #writes = new Map<string, () => Promise<void>>();
  #writing: Promise<void> | undefined;
  /**
   * Scopes whose checkpoint changed since the last flush, written together at most every 2 s. A
   * detail's entry holds its state as of the change, so leaving the task before the flush still
   * writes what it last showed.
   */
  readonly #dirty = new Map<string, Dirty>();
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #quietRequest: { cancel?: () => void } | undefined;
  readonly #whenQuiet: CheckpointQuietGate | undefined;
  #candidate: ShellCandidate | undefined;
  /** Arrived too late to supply this socket's cursor. Never settle it against that attach. */
  #lateShell: (ShellCandidate & { fence: number }) | undefined;
  /** Only login-bound storage can be read and shown before a socket attempt. */
  #startup: Promise<void> | "read" | undefined;
  #identity: ScopedPersonalIdentity | undefined;
  #sessionId: AuthSessionId | undefined;
  #generation = 0;
  #authority = 0;
  #warmCheckpoint:
    | {
        readonly threadId: string;
        readonly authority: number;
        readonly until: number;
        readonly read: Promise<PersonalStreamCheckpoint | null>;
      }
    | undefined;
  #send: ((frame: ScopedClientMessage) => void) | undefined;
  #background = false;
  #shellReady = false;
  #earlyBytes = 0;
  #attachment = 0;
  // A phone can disconnect in the same turn as the background flush. Only a new
  // subscription (or loss of authority) supersedes that last synchronized cut.
  #shellSubscription = 0;
  #watchPending = false;
  readonly #early: Frame[] = [];
  /** Live stream identities this socket's Host named, by handle. */
  readonly #handles = new Map<number, LiveIdentity>();
  readonly #deferred = new Set<ObservedDetail>();
  #selected: string | undefined;
  #prefetch: { detail: ObservedDetail; stop: () => void } | undefined;

  readonly cache: PersonalStreamCache | undefined;
  /** The Deployment a saved start is read for, also cleared when no viewer is known yet. */
  readonly #cacheDeploymentId: string | undefined;
  /**
   * The cache fence this stream's identity was confirmed under, or its saved login's shell was
   * saved under; its writes carry it. One that could not be read stays so: a later one could be
   * newer than a sign-out.
   */
  #fence: Promise<number> | undefined;
  #fenced = false;
  readonly #tabs: PersonalTabsPort | undefined;
  /** Set once this viewer's saved tabs were taken in, and none are written before: the last save. */
  #savedTabs: { value: string | undefined } | undefined;

  constructor(
    cache?: PersonalStreamCache,
    resources?: PersonalResourcePort,
    cacheDeploymentId?: string,
    released?: () => void,
    whenQuiet?: CheckpointQuietGate,
    savedStart: SavedStartPolicy = "after-confirmation",
    tabs?: PersonalTabsPort,
  ) {
    this.cache = cache;
    this.#tabs = tabs;
    this.#whenQuiet = whenQuiet ?? cache?.whenQuiet;
    this.#resources = resources;
    this.#cacheDeploymentId = cacheDeploymentId;
    this.#released = released;
    if (savedStart === "immediate") {
      const authority = this.#authority;
      this.#startup = this.#restore()
        .catch(() => undefined)
        .then(() => {
          this.#startup = "read";
          if (authority === this.#authority && !this.#identity && !this.#send) this.#reconcile();
        });
    }
  }

  /** Told after the stream lets go of an inactive scope, so what was built on it can go too. */
  readonly #released: (() => void) | undefined;

  peekDetail(scope: DetailScope) {
    return this.#details.get(scopeKey(scope));
  }

  detail(scope: DetailScope) {
    const key = scopeKey(scope);
    const existing = this.#details.get(key);
    if (existing) return existing;
    const detail: ObservedDetail = {
      scope,
      transcript: new ThreadTranscriptStore(),
      text: new ItemTextStore(() => this.#background),
      observers: 0,
      heldBytes: 0,
      liveBytes: 0,
      revision: 0,
      subscriptions: 0,
      recut: () => {
        if (detail.slot) this.#subscribe(detail, false, true);
      },
      identity: () => this.#identity,
    };
    this.#details.set(key, detail);
    return detail;
  }

  select(scope: Extract<DetailScope, { kind: "thread" }> | undefined) {
    const key = scope && scopeKey(scope);
    if (key === this.#selected) return;
    this.#selected = key;
    if (scope && key) {
      const detail = this.detail(scope);
      this.#details.delete(key);
      this.#details.set(key, detail);
    }
    this.#readerChanged();
  }

  observe(scope: DetailScope) {
    const detail = this.detail(scope);
    detail.observers++;
    this.#details.delete(scopeKey(scope));
    this.#details.set(scopeKey(scope), detail);
    this.#readerChanged();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      detail.observers--;
      this.#reconcile();
    };
  }

  /** The watched kinds changed; tell the Host once this task settles. */
  watchResources() {
    if (!this.#send || this.#watchPending) return;
    this.#watchPending = true;
    queueMicrotask(() => {
      this.#watchPending = false;
      this.#watchResources();
    });
  }

  /** Join the early read (including the selected scope), or read just for this attach. */
  async restore() {
    if (!this.#startup) return this.#restore();
    if (this.#identity) return;
    await this.#startup;
    const saved = this.#selected ? this.#details.get(this.#selected)?.saved : undefined;
    if (saved && saved !== "read") await saved.read;
  }

  async #restore() {
    if (!this.cache || this.#send || this.#identity) return;
    const authority = this.#authority;
    let open: ObservedDetail | undefined;
    let held: PersonalStreamCheckpoint | null | undefined;
    let read: Promise<PersonalStreamCheckpoint | null> | undefined;
    const shell = await this.cache
      .latestShell(this.#cacheDeploymentId, (identity) => {
        if (!this.#startup || !this.#selected || this.#authority !== authority || this.#identity)
          return;
        open = this.#details.get(this.#selected);
        if (!open || open.saved || open.scope.kind !== "thread") return;
        read = this.#load({
          ...identity,
          scopeKey: scopeKey(open.scope),
          format: personalCacheFormat,
        }).then((value) => {
          held = value;
          return value;
        });
      })
      .catch(() => null);
    if (!shell || this.#authority !== authority || this.#identity || (this.#send && !this.#startup))
      return;
    let candidate = validShellCheckpoint(shell);
    if (
      !candidate ||
      (this.#cacheDeploymentId && candidate.identity.deploymentId !== this.#cacheDeploymentId)
    )
      return;
    if (this.#startup) {
      if (this.#tabs || read) {
        const tabs = await this.#readTabs(candidate.identity);
        if ((await this.cache.fence(candidate.identity)) !== shell.fence) return;
        if (this.#authority !== authority || this.#identity) return;
        candidate = { ...candidate, tabs };
      }
      this.#fence = Promise.resolve(shell.fence);
      if (this.#send) {
        this.#lateShell = { ...candidate, fence: shell.fence };
        return;
      }
      this.#candidate = candidate;
      // Recheck the selection after storage and the login fence. A slow read is shared
      // with the usual detail path, without delaying the list any longer.
      if (
        open &&
        read &&
        !open.saved &&
        this.#selected &&
        this.#details.get(this.#selected) === open
      ) {
        if (held === undefined) {
          this.#warmCheckpoint = {
            threadId: open.scope.threadId,
            authority,
            until: Date.now() + 5_000,
            // This result may arrive after the list's login check.
            read: read.then(async (value) =>
              value && (await this.cache!.fence(value.scope).catch(() => -1)) === shell.fence
                ? value
                : null,
            ),
          };
        } else {
          const saved = held && validDetailCheckpoint(held, open.scope, candidate.identity);
          open.saved = "read";
          if (saved) this.#installDetail(open, saved, open.transcript.getSnapshot().generation);
          else open.transcript.begin(++this.#generation, false);
        }
      }
      this.#installShell(candidate);
      return;
    }
    const details = new Map<string, DetailCheckpoint>();
    const selected = this.#selected ? this.#details.get(this.#selected) : undefined;
    if (selected) {
      const held = await this.cache
        .load({
          ...candidate.identity,
          scopeKey: scopeKey(selected.scope),
          format: personalCacheFormat,
        })
        .catch(() => null);
      const detail = held && validDetailCheckpoint(held, selected.scope, candidate.identity);
      if (detail) details.set(scopeKey(selected.scope), detail);
    }
    if (this.#authority !== authority || this.#send || this.#identity) return;
    this.#candidate = { ...candidate, details };
  }

  /** The login is still provisional until the Host answers the attach. */
  get showingSavedStart() {
    return this.#startup !== undefined && this.#candidate !== undefined;
  }

  /** Counts sockets; a scope repair on one socket keeps its attachment. */
  get attachment() {
    return this.#attachment;
  }

  /** The current socket has delivered its first shell cut. */
  get ready() {
    return this.#shellReady;
  }

  sendWorkspace(
    message: Extract<ScopedClientMessage, { type: "client.workspace" | "client.workspace.result" }>,
  ) {
    this.#send?.(message);
  }

  attach(send: (message: ScopedClientMessage) => void, currentApiVersion?: number) {
    this.disconnect();
    this.#send = send;
    this.#attachment++;
    this.#fenced = false;
    const generation = ++this.#generation;
    this.#shellSubscription++;
    this.shell.begin(generation, true);
    const candidate = this.#candidate;
    // A reconnect still holds every row in memory, even when they don't fit on disk.
    const cursor =
      candidate?.shell.cursor ?? this.#cursor(shellScope, this.shell.getSnapshot().through);
    const selected =
      this.#selected && !this.#background ? this.#details.get(this.#selected) : undefined;
    const subscription = selected && !this.#mustLoad(selected) && this.#subscribe(selected, true);
    const saved = subscription && candidate?.details.get(scopeKey(subscription.scope));
    // The selected task's saved cut waits for the Host's reply on its own subscription.
    if (selected && subscription && saved)
      selected.unconfirmed = { saved, generation: subscription.generation };
    const interests = this.#interests();
    send({
      type: "client.attach",
      apiVersion: apiVersionForHost(currentApiVersion),
      ...(candidate
        ? { expectedSessionId: candidate.sessionId }
        : this.#sessionId
          ? { expectedSessionId: this.#sessionId }
          : {}),
      generation,
      ...interests,
      ...(cursor ? { cursor } : {}),
      ...(subscription && subscription.scope.kind === "thread"
        ? {
            selected: {
              ...subscription,
              scope: subscription.scope,
              ...(saved ? { cursor: saved.cursor } : {}),
            },
          }
        : {}),
    });
    this.#reconcile();
  }

  disconnect() {
    // Freeze can follow backgrounding before the next checkpoint timer.
    if (this.#background) this.flushCheckpoints();
    this.#send = undefined;
    this.#prefetch?.stop();
    this.#handles.clear();
    this.#shellReady = false;
    this.#early.length = 0;
    this.#earlyBytes = 0;
    this.#deferred.clear();
    for (const detail of this.#slots.values()) {
      this.#deactivate(detail);
      // A read that missed this subscription's cursor can still paint after a transient close.
      const late = detail.unconfirmed;
      if (this.#startup && late?.generation === 0)
        queueMicrotask(() => {
          if (this.#send || detail.unconfirmed !== late || !this.#canShowSaved(detail)) return;
          delete detail.unconfirmed;
          this.#installDetail(detail, late.saved, detail.transcript.getSnapshot().generation);
        });
    }
    this.shell.begin(++this.#generation, true);
    // A refusal also disconnects, then clears the viewer in the same turn.
    const late = this.#lateShell;
    if (late)
      void this.cache!.fence(late.identity)
        .then((fence) => {
          if (late !== this.#lateShell) return;
          if (fence !== late.fence) {
            this.#lateShell = undefined;
            return;
          }
          if (this.#send) return;
          this.#candidate = late;
          this.#lateShell = undefined;
          this.#installShell(late);
          this.#reconcile();
        })
        .catch(() => undefined);
  }

  /**
   * Clears a viewer's saved state, durably against any other writer. With no viewer known yet (a
   * refusal before the saved start was read), the whole Deployment's, or everything this storage
   * holds when the Deployment is not known either. The cache orders it before any later fence.
   * `next` is who the Host names now: a device that keeps the tabs still has them for that viewer.
   */
  #purge(identity: ScopedPersonalIdentity | undefined, next?: ScopedPersonalIdentity) {
    if (!this.cache) return;
    this.#fence = undefined;
    this.#fenced = false;
    const same =
      next !== undefined &&
      next.deploymentId === identity?.deploymentId &&
      next.viewerId === identity.viewerId;
    // What was read is not read again: a tab that ended since would come back. It is only written.
    this.#savedTabs = same && this.#savedTabs ? { value: undefined } : undefined;
    const cleared = identity
      ? this.cache[this.#tabs && same ? "removeHistory" : "removeViewer"](identity)
      : this.#cacheDeploymentId !== undefined
        ? this.cache.removeDeployment(this.#cacheDeploymentId)
        : this.cache.clear();
    void cleared.catch(() => undefined);
  }

  /** This viewer is the socket's: its writes from now on carry the cache's current fence. */
  #confirm(identity: ScopedPersonalIdentity) {
    this.#lateShell = undefined;
    this.#identity = identity;
    this.#takeFence(identity);
    if (this.#tabs && !this.#savedTabs) {
      const authority = this.#authority;
      void this.#readTabs(identity).then((read) => {
        if (authority === this.#authority) this.#showTabs(read);
      });
    }
  }

  async #readTabs(identity: Identity): Promise<TabsRead | undefined> {
    if (!this.#tabs || !this.cache) return;
    const scope = { ...identity, scopeKey: "tabs", format: personalCacheFormat } as const;
    try {
      const held = await this.cache.load(scope);
      const read = SavedDeviceTabsSchema.safeParse(held?.kind === "tabs" ? held.state : null);
      if (!read.success) return { saved: null };
      return { saved: held!.scope.epoch === identity.epoch ? read.data : withoutHome(read.data) };
    } catch {
      return undefined;
    }
  }

  #showTabs(read: TabsRead | undefined) {
    if (!this.#tabs || this.#savedTabs) return;
    if (read) {
      this.#savedTabs = { value: JSON.stringify(read.saved) };
      if (read.saved) this.#tabs.restore(read.saved);
    }
    this.tabsChanged();
  }

  /** What a start without the Host would show of the tabs may differ now. */
  tabsChanged() {
    if (this.#tabs && this.#readIdentity()) this.#markDirty("tabs", undefined);
  }

  /**
   * Written under a saved login too: what is done here with no Host must outlive this run. The
   * storage still holds each write to that login and to its fence.
   */
  async #writeTabs() {
    const identity = this.#readIdentity();
    const authority = this.#authority;
    const current = () => authority === this.#authority;
    if (!identity || !this.#tabs || !this.cache) return;
    // Nothing is written over a record that could not be read: it is read again first.
    if (!this.#savedTabs) {
      const read = await this.#readTabs(identity);
      if (!current()) return;
      if (!read) {
        this.#dirty.set("tabs", undefined);
        return;
      }
      this.#showTabs(read);
    }
    const saving = this.#saveTabs(identity, current);
    if (!saving) return;
    const written = await saving;
    if (!current()) return;
    if (written) this.#savedTabs = { value: written };
    // Left for the next flush, without asking for one.
    else this.#dirty.set("tabs", undefined);
  }

  /** Answers with what it wrote, if it did. Undefined when there is nothing new to write. */
  #saveTabs(identity: Identity, current: () => boolean): Promise<string | false> | undefined {
    const state = this.#tabs?.saved();
    const value = JSON.stringify(state);
    if (!state || !this.cache || value === this.#savedTabs?.value) return;
    const scope = { ...identity, scopeKey: "tabs", format: personalCacheFormat } as const;
    const session = this.#sessionId;
    return Promise.resolve(this.#fence)
      .then((fence = -1) =>
        this.cache!.commit({ scope, kind: "tabs", state }, current, fence, session),
      )
      .then(
        (written) => written && value,
        () => false,
      );
  }

  #takeFence(identity: ScopedPersonalIdentity) {
    this.#fenced = true;
    this.#fence = this.cache?.fence(identity).catch(() => -1);
  }

  setBackground(background: boolean) {
    if (background === this.#background) return;
    this.#background = background;
    if (background) {
      this.#prefetch?.stop();
      this.flushCheckpoints();
      for (const detail of this.#details.values()) detail.text.flush();
    }
    this.#reconcile();
  }

  clear(removeCheckpoints: boolean) {
    // The last of what was done here outlives this client. The storage still holds the write to
    // this login and its fence.
    const last = this.#savedTabs && !removeCheckpoints ? this.#readIdentity() : undefined;
    if (last) void this.#saveTabs(last, () => true);
    this.#lateShell = undefined;
    this.disconnect();
    this.#authority++;
    this.#warmCheckpoint = undefined;
    this.#savedTabs = undefined;
    const identity = this.#identity ?? this.#candidate?.identity;
    this.#identity = undefined;
    this.#fence = undefined;
    this.#fenced = false;
    this.#sessionId = undefined;
    this.#candidate = undefined;
    this.#dirty.clear();
    this.#cancelFlush();
    this.shell.begin(++this.#generation, false);
    for (const detail of this.#details.values()) {
      delete detail.saved;
      detail.transcript.begin(++this.#generation, false);
      detail.text.clear();
      delete detail.unconfirmed;
    }
    if (removeCheckpoints) this.#purge(identity);
    this.#evict();
  }

  /**
   * Applies one frame. `wireBytes` is the received text's size, checked against the frame's limit;
   * a frame from the socket must also carry its shell's session.
   */
  receive(input: unknown, wireBytes?: number) {
    const parsed = readScopedHostMessage(input);
    if (!parsed.success) return false;
    if (wireBytes !== undefined && wireBytes > personalHostFrameMaxBytes(parsed.data))
      throw new Error("Personal scope frame exceeds its encoded limit.");
    if (
      wireBytes !== undefined &&
      parsed.data.type === "host.snapshot" &&
      "tasks" in parsed.data.snapshot &&
      !parsed.data.snapshot.session
    )
      throw new Error("The Host omitted its authenticated shell identity.");
    if (!this.#send) return true;
    const frame = this.#resolveLive(parsed.data);
    if (!frame) return true;
    if (frame.type === "host.live") this.#creditLive(frame, wireBytes ?? bytes(frame));
    if (frame.subscriptionId === "shell") this.#receiveShell(frame);
    else if (this.#shellReady || frame.type === "host.live") this.#receiveDetail(frame);
    else this.#hold(frame, wireBytes ?? bytes(frame));
    return true;
  }

  #resolveLive(frame: ScopedHostMessage): Frame | undefined {
    if (frame.type === "host.live") {
      const { update: _update, ...identity } = frame;
      this.#handles.set(frame.handle, identity);
      if (this.#handles.size > maxLiveHandles)
        this.#handles.delete(this.#handles.keys().next().value!);
      return frame;
    }
    if (frame.type !== "host.text") return frame;
    const identity = this.#handles.get(frame.h);
    if (!identity) return undefined;
    this.#handles.delete(frame.h);
    this.#handles.set(frame.h, identity);
    const text = { offset: frame.o, totalLength: frame.n, text: frame.t };
    return {
      ...identity,
      update:
        frame.incomplete === undefined
          ? { operation: "append", ...text }
          : { operation: "replace", ...text, incomplete: frame.incomplete },
    };
  }

  // Durable detail waits for the socket's first shell cut, which carries the viewer identity.
  // Past the buffer cap the detail is set aside and resubscribed once the shell is ready.
  #hold(frame: Frame, size: number) {
    const detail = this.#currentDetail(frame);
    if (!detail || this.#deferred.has(detail)) return;
    if (this.#earlyBytes + size <= 256 * 1024 && this.#early.length < 128) {
      this.#earlyBytes += size;
      this.#early.push(frame);
      return;
    }
    this.#deferred.add(detail);
    const kept = this.#early.filter((held) => this.#currentDetail(held) !== detail);
    this.#early.splice(0, this.#early.length, ...kept);
    this.#earlyBytes = kept.reduce((total, held) => total + bytes(held), 0);
  }

  /** Resubscribes the shell; only an explicit refresh or a broken frame order asks for this. */
  repairShell() {
    if (!this.#send) return;
    const generation = ++this.#generation;
    this.#shellSubscription++;
    this.shell.begin(generation, true);
    this.#send({
      type: "client.subscribe",
      subscriptionId: "shell",
      scope: shellScope,
      generation,
    });
    for (const detail of this.#slots.values())
      if (!detail.transcript.getSnapshot().synchronized) this.#subscribe(detail, false, true);
    this.#watchResources();
  }

  #receiveShell(frame: Frame) {
    if (frame.generation !== this.shell.getSnapshot().generation) return;
    if (
      this.#candidate &&
      (frame.type === "host.snapshot" ||
        frame.type === "host.changes" ||
        frame.type === "host.synchronized")
    )
      this.#settleCandidate(frame);
    const previous = this.shell.getSnapshot();
    if (frame.type === "host.resource") {
      this.#resources?.changed(frame.revisions, frame.reply === true);
      return;
    }
    if (
      frame.type === "host.live" ||
      frame.type === "host.live-reset" ||
      frame.type === "host.removed"
    )
      return;
    if (frame.scope.kind !== "shell") return;
    // A cut behind what this client holds means the Host's history moved back.
    if (
      frame.type === "host.snapshot" &&
      this.#identity &&
      previous.through !== null &&
      BigInt(frame.throughSequence) < BigInt(previous.through)
    ) {
      this.#discardViewerCheckpoints(this.#identity, this.#identity);
      this.shell.resetHistory();
      for (const detail of this.#slots.values()) this.#subscribe(detail, false, true);
    }
    if (frame.type === "host.snapshot" && "tasks" in frame.snapshot) {
      const { deploymentId, viewerId, epoch } = frame.snapshot;
      const old = this.#identity;
      const sessionId = frame.snapshot.session?.sessionId;
      if (
        old &&
        (old.deploymentId !== deploymentId ||
          old.viewerId !== viewerId ||
          old.epoch !== epoch ||
          (this.#sessionId !== undefined && sessionId !== this.#sessionId))
      ) {
        this.#discardViewerCheckpoints(old, frame.snapshot);
        for (const detail of this.#slots.values()) this.#subscribe(detail, false, true);
      }
      this.#confirm({ deploymentId, viewerId, epoch });
      this.#sessionId = sessionId;
    }
    // Readiness is set before the shell publishes its first synchronized cut on this socket.
    const firstCut =
      frame.type === "host.synchronized" &&
      !this.#shellReady &&
      frame.throughSequence === previous.through;
    if (firstCut) {
      this.#shellReady = true;
      if (this.#identity && !this.#fenced) this.#takeFence(this.#identity);
    }
    // A frame that does not follow this cut breaks the Host's ordering; start the scope over.
    if (!this.shell.apply(frame)) {
      this.repairShell();
      return;
    }
    const gone =
      frame.type === "host.changes"
        ? frame.changes.flatMap((change) =>
            change.entityKind === "task" && change.operation === "remove" ? [change.entityId] : [],
          )
        : frame.type === "host.snapshot"
          ? [...previous.tasks.keys()].filter((id) => !this.shell.getSnapshot().tasks.has(id))
          : [];
    for (const threadId of gone) this.#forgetTask(threadId);
    // An attach names every task it holds, and reads each view anew by itself.
    if (this.#shellReady && !firstCut) this.#readNewTasks(previous.tasks);
    this.#ack(frame);
    this.#checkpoint(shellScope);
    if (firstCut) {
      const early = this.#early.splice(0);
      this.#earlyBytes = 0;
      for (const pending of early) this.#receiveDetail(pending);
      const deferred = [...this.#deferred];
      this.#deferred.clear();
      for (const detail of deferred) if (detail.slot) this.#subscribe(detail);
    }
  }

  /** The attach reply decides whether the saved state read for a cold start is this viewer's. */
  #settleCandidate(
    frame: Extract<
      ScopedHostMessage,
      { type: "host.snapshot" | "host.changes" | "host.synchronized" }
    >,
  ) {
    const candidate = this.#candidate!;
    this.#candidate = undefined;
    if (frame.type === "host.snapshot") {
      if (!("tasks" in frame.snapshot)) return;
      const { deploymentId, viewerId, epoch, session } = frame.snapshot;
      if (
        deploymentId !== candidate.identity.deploymentId ||
        viewerId !== candidate.identity.viewerId ||
        epoch !== candidate.identity.epoch ||
        session?.sessionId !== candidate.sessionId
      ) {
        // The incoming snapshot replaces the shell on its attach generation. Its identity
        // change lets the client forget the old viewer before publishing the replacement.
        if (this.#startup) {
          this.#discardViewerCheckpoints(candidate.identity, frame.snapshot);
          for (const detail of this.#slots.values()) this.#subscribe(detail, false, true);
        } else {
          this.#purge(candidate.identity, frame.snapshot);
          for (const detail of this.#details.values()) delete detail.unconfirmed;
        }
        return;
      }
    }
    // A reply that is not a snapshot resumed from the saved cursor under the saved session.
    this.#confirm(candidate.identity);
    this.#sessionId = candidate.sessionId;
    if (frame.type !== "host.snapshot" && !this.#startup) this.#installShell(candidate);
  }

  #installShell(candidate: ShellCandidate) {
    // Before the shell names a viewer, so whatever waits for one finds their tabs here.
    this.#showTabs(candidate.tabs);
    this.shell.apply({
      type: "host.snapshot",
      scope: shellScope,
      subscriptionId: "shell",
      generation: this.shell.getSnapshot().generation,
      throughSequence: candidate.shell.cursor.afterSequence,
      snapshot: candidate.shell.state,
    });
  }

  #discardViewerCheckpoints(identity: Identity, next: Identity) {
    this.#authority++;
    this.#warmCheckpoint = undefined;
    this.#purge(identity, next);
    this.#dirty.clear();
    this.#cancelFlush();
    this.#early.length = 0;
    this.#earlyBytes = 0;
    for (const detail of this.#details.values()) {
      delete detail.saved;
      detail.transcript.begin(++this.#generation, false);
      detail.text.clear();
      delete detail.unconfirmed;
    }
  }

  /** A saved login may supply read keys and resume cursors, never authority to write. */
  #readIdentity() {
    return this.#identity ?? (this.#startup ? this.#candidate?.identity : undefined);
  }

  #listsTask(threadId: string) {
    const shell = this.shell.getSnapshot();
    return (
      ((this.#shellReady && shell.synchronized) || this.showingSavedStart) &&
      shell.tasks.has(threadId)
    );
  }

  /**
   * A view can be open before its task is made, here or on another device. It was told there is no
   * such task, or is about to be: it asks again once the shell first lists it.
   */
  #readNewTasks(before: ReadonlyMap<string, unknown>) {
    const { tasks } = this.shell.getSnapshot();
    if (tasks === before) return;
    let unread = false;
    for (const detail of this.#details.values()) {
      const { threadId } = detail.scope;
      if (before.has(threadId) || !tasks.has(threadId)) continue;
      if (detail.transcript.getSnapshot().synchronized) continue;
      if (detail.slot) this.#subscribe(detail, false, true);
      else unread = true;
    }
    if (unread) this.#reconcile();
  }

  /** A task the shell no longer holds: its saved and retained cuts go, here and on disk. */
  #forgetTask(threadId: string) {
    if (this.#warmCheckpoint?.threadId === threadId) this.#warmCheckpoint = undefined;
    for (const [key, detail] of this.#details) {
      if (detail.scope.threadId !== threadId) continue;
      delete detail.unconfirmed;
      if (this.#startup) detail.saved = "read";
      if (detail.slot) continue;
      this.#dirty.delete(key);
      if (detail.observers > 0 || key === this.#selected) {
        delete detail.saved;
        detail.transcript.begin(++this.#generation, false);
      } else {
        this.#details.delete(key);
        this.#released?.();
      }
    }
    const identity = this.#identity;
    if (identity && this.cache)
      this.#enqueue(`thread-cache:${threadId}`, () => this.cache!.removeThread(identity, threadId));
  }

  #currentDetail(frame: Frame): ObservedDetail | undefined {
    if (frame.subscriptionId === "shell") return;
    const detail = this.#slots.get(frame.subscriptionId);
    if (
      detail &&
      frame.scope.kind !== "shell" &&
      frame.scope.threadId === detail.scope.threadId &&
      scopeKey(frame.scope) === scopeKey(detail.scope) &&
      frame.generation === detail.transcript.generation
    )
      return detail;
    return undefined;
  }

  #receiveDetail(frame: Frame) {
    if (frame.subscriptionId === "shell") return;
    const detail = this.#currentDetail(frame);
    if (!detail) return;
    if (frame.type === "host.live") {
      this.#live(detail, frame);
      return;
    }
    if (frame.type === "host.live-reset") {
      this.#liveReset(detail, frame);
      return;
    }
    if (this.#startup) detail.saved = "read";
    // The Host's first reply confirms a saved cut it resumed from; a snapshot or removal replaces it.
    const unconfirmed = detail.unconfirmed;
    if (unconfirmed) {
      delete detail.unconfirmed;
      if (
        unconfirmed.generation === frame.generation &&
        (frame.type === "host.changes" || frame.type === "host.synchronized")
      ) {
        this.#installDetail(detail, unconfirmed.saved, frame.generation);
        detail.saved = "read";
      }
    }
    if (!detail.transcript.apply(frame, this.#identity, true)) {
      this.#subscribe(detail, false, true);
      return;
    }
    if (
      this.#prefetch?.detail === detail &&
      (frame.type === "host.synchronized" || frame.type === "host.removed")
    )
      queueMicrotask(this.#prefetch.stop);
    if (frame.type === "host.removed") {
      this.#deactivate(detail);
      this.#removeCheckpoint(detail.scope);
      return;
    }
    this.#ack(frame);
    if (frame.type === "host.changes")
      for (const change of frame.changes) {
        if (change.entityKind !== "item") continue;
        if (change.operation === "remove" || finalizedItemText(change.value))
          detail.text.finishItem(change.entityId);
      }
    else if (frame.type === "host.snapshot" && "items" in frame.snapshot) {
      for (const item of frame.snapshot.items)
        if (finalizedItemText(item)) detail.text.finishItem(item.id);
      for (const item of frame.snapshot.activeItems)
        if (finalizedItemText(item)) detail.text.finishItem(item.id);
    }
    if (detail.held) {
      for (const [key, live] of detail.held) {
        if (BigInt(frame.throughSequence) < BigInt(live.afterSequence)) continue;
        detail.held.delete(key);
        detail.heldBytes -= bytes(live);
        this.#live(detail, live);
      }
    }
    this.#checkpoint(detail.scope, detail);
  }

  /**
   * The Host dropped this scope's queued live state: only the streams it names are still open, and
   * each is named again by a replace. Every other stream's text, held frame and provisional card goes.
   */
  #liveReset(detail: ObservedDetail, frame: Extract<Frame, { type: "host.live-reset" }>) {
    const open = new Set(frame.open.map(({ runId, streamId }) => `${runId}\n${streamId}`));
    for (const [key, live] of detail.held ?? []) {
      if (open.has(`${live.runId}\n${live.streamId}`)) continue;
      detail.held!.delete(key);
      detail.heldBytes -= bytes(live);
    }
    detail.text.keep(frame.open);
    for (const id of detail.transcript.getSnapshot().liveItems.keys())
      if (!detail.text.get(id)) detail.transcript.liveItem(undefined, id, true);
  }

  #live(detail: ObservedDetail, frame: Live) {
    const { synchronized, through, items, snapshot } = detail.transcript.getSnapshot();
    if (
      !synchronized ||
      through === null ||
      (frame.update.operation !== "close" &&
        finalizedItemText(
          items.get(frame.itemId) ??
            (snapshot?.nodeSubject?.id === frame.itemId ? snapshot.nodeSubject : undefined),
        ))
    )
      return;
    const result = detail.text.apply(frame, through);
    if (result === "applied") {
      for (const id of detail.transcript.getSnapshot().liveItems.keys())
        if (id !== frame.itemId && !detail.text.get(id))
          detail.transcript.liveItem(undefined, id, true);
      detail.transcript.liveItem(
        detail.text.item(frame.itemId),
        frame.itemId,
        !detail.text.get(frame.itemId)?.text,
      );
    }
    if (result === "repair") this.#resync(frame);
    if (result === "barrier") {
      const held = (detail.held ??= new Map());
      const key = liveFrameKey(frame);
      const previous = held.get(key);
      if (previous) detail.heldBytes -= bytes(previous);
      if (previous && frame.update.operation === "append") {
        held.delete(key);
        this.#resync(frame);
        return;
      }
      const length = bytes(frame);
      if (detail.heldBytes + length > 64 * 1024 || (!previous && held.size >= 16)) {
        held.delete(key);
        this.#resync(frame);
        return;
      }
      detail.heldBytes += length;
      held.set(key, frame);
    }
  }

  // Live frames spend the socket's credit; any ack after them returns it.
  #creditLive(frame: Live, size: number) {
    const detail = this.#currentDetail(frame);
    if (!detail || this.#background) return;
    detail.liveBytes += size;
    const through = detail.transcript.getSnapshot().through;
    if (detail.liveBytes < liveAckBytes || through === null) return;
    detail.liveBytes = 0;
    this.#send?.({
      type: "client.ack",
      subscriptionId: frame.subscriptionId,
      generation: frame.generation,
      throughSequence: through,
    });
  }

  #resync(frame: Live) {
    this.#send?.({
      type: "client.live.resync",
      subscriptionId: frame.subscriptionId,
      generation: frame.generation,
      runId: frame.runId,
      streamIds: [frame.streamId],
    });
  }

  #ack(frame: Extract<Frame, { throughSequence: string }>) {
    if (frame.type !== "host.snapshot" && frame.type !== "host.changes") return;
    if (frame.subscriptionId !== "shell") {
      const detail = this.#slots.get(frame.subscriptionId);
      if (detail) detail.liveBytes = 0;
    }
    this.#send?.({
      type: "client.ack",
      subscriptionId: frame.subscriptionId,
      generation: frame.generation,
      throughSequence: frame.throughSequence,
    });
  }

  #interests() {
    return this.#resources?.interests() ?? { interests: [], installed: {} };
  }

  #watchResources() {
    this.#send?.({
      type: "client.resources.watch",
      subscriptionId: "shell",
      generation: this.shell.getSnapshot().generation,
      ...this.#interests(),
    });
  }

  #observed(detail: ObservedDetail) {
    return detail.observers > 0 || scopeKey(detail.scope) === this.#selected;
  }

  // Register the real reader first so pressing the prefetched task keeps its subscription.
  #readerChanged() {
    if (this.#prefetch) this.#prefetch.stop();
    else this.#reconcile();
  }

  #reconcile() {
    for (const [slot, detail] of this.#slots) {
      if (!this.#background && this.#observed(detail)) continue;
      this.#unsubscribe(slot, detail);
    }
    if (this.#send && !this.#background) {
      const selected = this.#selected ? this.#details.get(this.#selected) : undefined;
      if (selected && !selected.slot && !this.#mustLoad(selected)) {
        if (this.#slots.size === detailIds.length) {
          const first = this.#slots.entries().next();
          if (!first.done) this.#unsubscribe(...first.value);
        }
        this.#subscribe(selected);
      }
      for (const detail of this.#details.values())
        if (this.#observed(detail) && !detail.slot && !this.#mustLoad(detail))
          this.#subscribe(detail);
    } else
      for (const detail of this.#details.values())
        if (this.#observed(detail) && !detail.slot) this.#mustLoad(detail);
    this.#evict();
  }

  /** A spare subscription only. Never start a connection or attach a view and its side reads. */
  prefetchThread(scope: Extract<DetailScope, { kind: "thread" }>) {
    if (
      this.#prefetch ||
      this.#background ||
      !this.#send ||
      !this.#shellReady ||
      !this.#listsTask(scope.threadId)
    )
      return;
    const task = this.shell.getSnapshot().tasks.get(scope.threadId)!;
    // A live subscription asks the Runner for held text. Only warm local data during work.
    if (
      task.status === "running" ||
      task.status === "waiting" ||
      (task.work && !taskWorkIsIdle(task.work))
    )
      return this.warmThreadCheckpoint(scope);
    // Count readers still waiting for disk too. Leave the last slot for real demand.
    const readers = [...this.#details.values()].filter((detail) => this.#observed(detail));
    if (readers.length >= detailIds.length - 1) return;
    const detail = this.detail(scope);
    if (this.#observed(detail) || detail.transcript.getSnapshot().snapshot) return;
    const stop = () => {
      if (this.#prefetch?.stop !== stop) return;
      this.#prefetch = undefined;
      clearTimeout(timer);
      detail.observers--;
      this.#reconcile();
    };
    const timer = setTimeout(stop, 5_000);
    this.#prefetch = { detail, stop };
    detail.observers++;
    this.#reconcile();
  }

  /** Warm one read without creating a detail, changing selection, or claiming a socket slot. */
  warmThreadCheckpoint(scope: Extract<DetailScope, { kind: "thread" }>): void {
    const cache = this.cache;
    const key = this.#key(scope);
    if (!cache || !key || !this.#listsTask(scope.threadId)) return;
    const detail = this.peekDetail(scope);
    if (detail?.saved || detail?.transcript.getSnapshot().snapshot) return;
    const now = Date.now();
    if (
      this.#warmCheckpoint?.threadId === scope.threadId &&
      this.#warmCheckpoint.authority === this.#authority &&
      this.#warmCheckpoint.until > now
    )
      return;
    this.#warmCheckpoint = {
      threadId: scope.threadId,
      authority: this.#authority,
      until: now + 5_000,
      read: this.#load(key),
    };
  }

  /** Whether a scope must first read its saved checkpoint, so it can paint it and resume from it. */
  #mustLoad(detail: ObservedDetail) {
    if (detail.saved === "read") return false;
    if (detail.transcript.getSnapshot().snapshot) {
      detail.saved = "read";
      return false;
    }
    const identity = this.#readIdentity();
    if (!identity || !this.cache) {
      if (!this.#send && this.#startup === "read") {
        detail.saved = "read";
        detail.transcript.begin(++this.#generation, false);
      }
      return false;
    }
    if (!detail.saved) detail.saved = { read: this.#readDetail(detail, identity) };
    const pending = detail.saved;
    // Only a socket needs a deadline. A slow disk can still supply a cut while offline.
    if (this.#send && pending.timer === undefined) {
      pending.timer = setTimeout(() => {
        delete pending.timer;
        if (!this.#send || detail.saved !== pending) return;
        // An immediate start may still need this read if the socket drops before replying.
        if (this.#startup) pending.timer = null;
        else detail.saved = "read";
        if (this.#details.get(scopeKey(detail.scope)) === detail) this.#reconcile();
      }, savedStartWaitMs);
    }
    return pending.timer !== null;
  }

  #canShowSaved(detail: ObservedDetail) {
    const { threadId } = detail.scope;
    return (
      this.showingSavedStart ||
      this.#listsTask(threadId) ||
      (this.#startup &&
        !this.#send &&
        this.#identity &&
        this.shell.getSnapshot().tasks.has(threadId))
    );
  }

  async #readDetail(detail: ObservedDetail, identity: Identity) {
    const authority = this.#authority;
    const key = {
      ...identity,
      scopeKey: scopeKey(detail.scope),
      format: personalCacheFormat,
    } as const;
    const warm = this.#warmCheckpoint;
    const matches = detail.scope.kind === "thread" && warm?.threadId === detail.scope.threadId;
    if (matches) this.#warmCheckpoint = undefined;
    const held = await (matches && warm.authority === authority && warm.until > Date.now()
      ? warm.read
      : this.#load(key));
    if (this.#authority !== authority || !detail.saved || detail.saved === "read") return;
    if (detail.saved.timer !== null) clearTimeout(detail.saved.timer);
    detail.saved = "read";
    const saved = held && validDetailCheckpoint(held, detail.scope, identity);
    if (!detail.transcript.getSnapshot().snapshot) {
      // A login-bound checkpoint can also cover a thread beyond the saved shell's bounded list.
      // Once the Host answers, unlisted scopes need their own subscription's confirmation.
      if (saved && !detail.slot && this.#canShowSaved(detail)) {
        this.#installDetail(detail, saved, detail.transcript.getSnapshot().generation);
      } else if (saved) detail.unconfirmed = { saved, generation: 0 };
      else if (this.#startup && !detail.slot) detail.transcript.begin(++this.#generation, false);
    }
    if (this.#details.get(scopeKey(detail.scope)) === detail) this.#reconcile();
  }

  async #load(key: PersonalCacheScope) {
    try {
      return await this.cache!.load(key);
    } catch {
      return null;
    }
  }

  #installDetail(detail: ObservedDetail, saved: DetailCheckpoint, generation: number) {
    return detail.transcript.apply(
      {
        type: "host.snapshot",
        scope: detail.scope,
        subscriptionId: detail.slot ?? "detail:0",
        generation,
        throughSequence: saved.cursor.afterSequence,
        snapshot: saved.state,
      },
      this.#readIdentity(),
    );
  }

  #unsubscribe(slot: DetailId, detail: ObservedDetail) {
    this.#send?.({
      type: "client.unsubscribe",
      subscriptionId: slot,
      generation: detail.transcript.getSnapshot().generation,
    });
    this.#deactivate(detail);
  }

  #subscribe(detail: ObservedDetail, attaching = false, repair = false) {
    if (
      detail.scope.kind === "node" &&
      !detail.slot &&
      [...this.#slots.values()].filter((value) => value.scope.kind === "node").length >= 2
    )
      return;
    const slot = detail.slot ?? detailIds.find((id) => !this.#slots.has(id));
    if (!slot) return;
    const generation = ++this.#generation;
    detail.controller?.abort();
    detail.controller = new AbortController();
    detail.revision++;
    detail.subscriptions++;
    detail.held = undefined;
    detail.heldBytes = 0;
    detail.liveBytes = 0;
    detail.slot = slot;
    this.#slots.set(slot, detail);
    detail.transcript.begin(generation, true);
    detail.text.generation(generation);
    if (repair) delete detail.unconfirmed;
    if (detail.unconfirmed) detail.unconfirmed.generation = generation;
    const cursor =
      !repair && detail.transcript.canResume()
        ? this.#cursor(detail.scope, detail.transcript.getSnapshot().through)
        : detail.unconfirmed?.saved.cursor;
    const subscription = {
      subscriptionId: slot,
      scope: detail.scope,
      generation,
      ...(cursor ? { cursor } : {}),
      acceptDeferredWork: true,
    } satisfies Omit<Subscribe, "type">;
    if (!attaching) this.#send?.({ type: "client.subscribe", ...subscription });
    return subscription;
  }

  #deactivate(detail: ObservedDetail) {
    if (detail.slot) this.#slots.delete(detail.slot);
    detail.slot = undefined;
    detail.revision++;
    detail.controller?.abort();
    detail.controller = undefined;
    detail.held = undefined;
    detail.heldBytes = 0;
    detail.text.clear();
    detail.transcript.begin(++this.#generation, true);
  }

  /**
   * Keeps the most recently shown inactive scopes whole, so returning to one paints it at once and
   * resumes from its cursor. Expanded scopes count card overhead alongside inline text and do not
   * bypass the memory budget once inactive.
   */
  #evict() {
    let kept = 0;
    let text = 0;
    const inactive = [...this.#details.entries()].reverse();
    for (const [key, detail] of inactive) {
      if (detail.slot || key === this.#selected) continue;
      const state = detail.transcript.getSnapshot();
      const { items, expanded } = state;
      if (items.size > 0) {
        text += this.#inlineText(items) + items.size * 512;
        kept++;
        if ((!expanded && kept <= 2) || (kept <= retainedDetails && text <= retainedTextBudget))
          continue;
      }
      if (detail.observers > 0) {
        if (items.size) detail.transcript.begin(++this.#generation, false);
      } else {
        this.#details.delete(key);
        this.#released?.();
      }
    }
  }

  readonly #inlineTexts = new WeakMap<ReadonlyMap<string, TranscriptItem>, number>();

  /** The inline text a window holds: what makes one large, without serializing it. */
  #inlineText(items: ReadonlyMap<string, TranscriptItem>) {
    let length = this.#inlineTexts.get(items);
    if (length !== undefined) return length;
    length = 0;
    for (const item of items.values()) if ("text" in item) length += item.text?.length ?? 0;
    this.#inlineTexts.set(items, length);
    return length;
  }

  #key(scope: PersonalScope): PersonalCacheScope | undefined {
    const identity = this.#readIdentity();
    if (!identity) return;
    return { ...identity, scopeKey: scopeKey(scope), format: personalCacheFormat };
  }

  #cursor(scope: PersonalScope, through: string | null): PersonalResumeCursor | undefined {
    const identity = this.#readIdentity();
    if (!identity || through === null) return;
    return { ...identity, scopeKey: scopeKey(scope), afterSequence: through };
  }

  #checkpoint(scope: PersonalScope, detail?: ObservedDetail) {
    if (!this.cache || !this.#identity) return;
    // Only a synchronized cut is worth saving; a catch-up frame never replaces the last one marked.
    if (detail && !detail.transcript.synchronized) return;
    this.#markDirty(scopeKey(scope), detail && { detail, state: detail.transcript.getSnapshot() });
  }

  #markDirty(key: PersonalCacheScope["scopeKey"], entry: Dirty) {
    this.#dirty.set(key, entry);
    if (!this.#quietRequest) {
      this.#flushTimer ??= setTimeout(
        () => this.flushCheckpoints({ defer: true }),
        checkpointIntervalMs,
      );
    }
  }

  #cancelFlush() {
    if (this.#flushTimer !== undefined) clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const request = this.#quietRequest;
    this.#quietRequest = undefined;
    request?.cancel?.();
  }

  /** Writes changed scopes now unless the periodic flush is allowed to wait for idle time. */
  flushCheckpoints(options: { readonly defer?: boolean } = {}) {
    if (options.defer && this.#quietRequest) return;
    this.#cancelFlush();
    if (this.#dirty.size === 0) return;
    const whenQuiet = this.#whenQuiet;
    const idle = globalThis.requestIdleCallback;
    if (options.defer && !this.#background && (whenQuiet || idle)) {
      const request: { cancel?: () => void } = {};
      this.#quietRequest = request;
      const flush = () => {
        if (this.#quietRequest === request) this.flushCheckpoints();
      };
      if (whenQuiet) {
        const cancel = whenQuiet(flush, { maxDelayMs: 5_000 });
        if (cancel) request.cancel = cancel;
      } else {
        const id = idle(flush, { timeout: 1_000 });
        request.cancel = () => globalThis.cancelIdleCallback?.(id);
      }
      return;
    }
    if (this.#dirty.delete("tabs")) this.#enqueue("tabs", () => this.#writeTabs());
    const dirty = [...this.#dirty];
    this.#dirty.clear();
    const identity = this.#identity;
    if (!identity) return;
    const written = this.#fence;
    if (!written) return;
    for (const [key, entry] of dirty) {
      const checkpoint = this.#checkpointOf(entry);
      if (!checkpoint) continue;
      const authority = this.#authority;
      const detail = entry?.detail;
      const generation = () => (detail ? detail.subscriptions : this.#shellSubscription);
      const taken = generation();
      const current = () =>
        authority === this.#authority &&
        generation() === taken &&
        (!detail || !detail.transcript.getSnapshot().expanded);
      const session = this.#sessionId;
      const preparing = written
        .then((fence) =>
          fence >= 0 && current() ? preparePersonalCheckpoint(checkpoint, fence) : null,
        )
        .catch(() => null);
      this.#enqueue(key, async () => {
        const prepared = await preparing;
        if (prepared)
          await this.cache!.commit(checkpoint, current, prepared.fence, session, prepared);
      });
    }
  }

  #checkpointOf(entry: Dirty): PersonalStreamCheckpoint | undefined {
    const scope = entry?.detail.scope ?? shellScope;
    const state = entry?.state ?? this.shell.getSnapshot();
    const cursor = this.#cursor(scope, state.through);
    const key = this.#key(scope);
    if (!cursor || !key || !state.synchronized) return;
    if (entry) {
      const { detail } = entry;
      // A scope let go for recency still writes what it showed; one replaced by another does not.
      const held = this.#details.get(key.scopeKey);
      if (held && held !== detail) return;
      if (detail.transcript.getSnapshot().expanded) return;
      const snapshot = detail.transcript.checkpoint(entry.state);
      if (!snapshot) return;
      const strip = (item: import("@opensteer/protocol/transcript").TranscriptItem) => {
        if (item.kind !== "message" || item.clientSendKey === undefined) return item;
        const { clientSendKey: _discard, ...view } = item;
        return view;
      };
      return {
        scope: key,
        cursor,
        kind: "detail",
        folded: true,
        state: {
          ...snapshot,
          items: snapshot.items.map(strip),
          activeItems: snapshot.activeItems.map(strip),
        },
      };
    }
    const snapshot = this.shell.checkpoint();
    if (!snapshot?.session || snapshot.session.sessionId !== this.#sessionId) return;
    return {
      scope: key,
      cursor,
      kind: "shell",
      state: snapshot,
    };
  }

  #removeCheckpoint(scope: PersonalScope) {
    const key = this.#key(scope);
    this.#dirty.delete(scopeKey(scope));
    if (key && this.cache) this.#enqueue(key.scopeKey, () => this.cache!.remove(key));
  }

  #enqueue(key: string, write: () => Promise<void>) {
    this.#writes.set(key, write);
    if (this.#writing) return;
    this.#writing = Promise.resolve().then(async () => {
      try {
        for (const [scope, next] of this.#writes) {
          this.#writes.delete(scope);
          await next().catch(() => undefined);
        }
      } finally {
        this.#writing = undefined;
      }
    });
  }
}

function validShellCheckpoint(held: PersonalStreamCheckpoint): ShellCandidate | undefined {
  if (held?.kind !== "shell" || held.scope?.format !== personalCacheFormat) return;
  const cursor = PersonalResumeCursorSchema.safeParse(held.cursor);
  if (!cursor.success || cursor.data.scopeKey !== "shell") return;
  const identity = {
    deploymentId: cursor.data.deploymentId,
    viewerId: cursor.data.viewerId,
    epoch: cursor.data.epoch,
  };
  const frame = ScopedHostMessageSchema.safeParse({
    type: "host.snapshot",
    scope: shellScope,
    subscriptionId: "shell",
    generation: 1,
    throughSequence: cursor.data.afterSequence,
    snapshot: held.state,
  });
  if (!frame.success || frame.data.type !== "host.snapshot" || !("tasks" in frame.data.snapshot))
    return;
  const state = frame.data.snapshot;
  if (
    !sameIdentity(held.scope, identity) ||
    held.scope.scopeKey !== "shell" ||
    !sameIdentity(state, identity) ||
    !state.session ||
    state.session.user.id !== identity.viewerId
  )
    return;
  return {
    identity,
    sessionId: state.session.sessionId,
    shell: { cursor: cursor.data, state },
    details: new Map(),
  };
}

function validDetailCheckpoint(
  held: PersonalStreamCheckpoint,
  scope: DetailScope,
  identity: Identity,
): DetailCheckpoint | undefined {
  const key = scopeKey(scope);
  if (
    held?.kind !== "detail" ||
    held.scope?.format !== personalCacheFormat ||
    !sameIdentity(held.scope, identity) ||
    held.scope.scopeKey !== key
  )
    return;
  const cursor = PersonalResumeCursorSchema.safeParse(held.cursor);
  if (!cursor.success || !sameIdentity(cursor.data, identity) || cursor.data.scopeKey !== key)
    return;
  const frame = ScopedHostMessageSchema.safeParse({
    type: "host.snapshot",
    scope,
    subscriptionId: "detail:0",
    generation: 1,
    throughSequence: cursor.data.afterSequence,
    snapshot: held.state,
  });
  if (
    !frame.success ||
    frame.data.type !== "host.snapshot" ||
    "tasks" in frame.data.snapshot ||
    frame.data.snapshot.nextAfter != null
  )
    return;
  const state = frame.data.snapshot;
  // Saved by an app that did not always ask for folded work: steps may be missing from it, and no
  // later change brings them.
  if (
    scope.kind === "thread" &&
    !held.folded &&
    state.nextBefore &&
    !state.items.some((item) => "deferredWork" in item && item.deferredWork)
  )
    return;
  return { cursor: cursor.data, state };
}

function sameIdentity(
  a: Pick<PersonalCacheScope, "deploymentId" | "viewerId" | "epoch">,
  b: Pick<PersonalCacheScope, "deploymentId" | "viewerId" | "epoch">,
) {
  return a.deploymentId === b.deploymentId && a.viewerId === b.viewerId && a.epoch === b.epoch;
}
