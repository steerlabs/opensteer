import { utf8ByteLength } from "@opensteer/core";
import { type HostApiClient, type PersonalInputQueue } from "@opensteer/protocol";
import type {
  TranscriptItem,
  TranscriptItemResult,
  TranscriptOrderCursor,
} from "@opensteer/protocol/transcript";
import { classifyClientFailure } from "../connections/operation-error.js";
import {
  HostClientRequestError,
  type RequestView,
  type RunQueueEntry,
  type TranscriptEntry,
} from "./client.js";
import { FencedReads, type FencedRead } from "./fenced-reads.js";
import { unwrapRpcResult } from "./host-session-client.js";
import type { ObservedDetail } from "./scoped-personal-stream.js";
import { transcriptCard } from "./transcript-item-view.js";
import {
  placeRunCards,
  withLiveItems,
  finalizedItemText,
  type TranscriptState,
} from "./thread-transcript-store.js";

type ContextRead = { readonly messageId: string } | "earlier" | "later" | null;

export interface ThreadViewState {
  readonly messageContext?:
    | {
        readonly messageId: string;
        readonly entries: readonly TranscriptEntry[];
        readonly earlier: boolean;
        readonly later: boolean;
      }
    | undefined;
  readonly entries: readonly TranscriptEntry[];
  readonly requests: readonly RequestView[];
  readonly runQueue: readonly RunQueueEntry[];
  readonly inputQueue: PersonalInputQueue | null;
  readonly synchronized: boolean;
  /** Local lookup finished. With no cuts, there was no saved transcript to show. */
  readonly savedStateRead?: boolean;
  readonly generation?: number;
  /** Counts the Host's repairs of this scope: each replaced what the reader holds. */
  readonly repairs?: number;
  /** Counts every snapshot installed (a subscription's cut or a repair): each replaced the rows. */
  readonly cuts?: number;
  readonly pendingRequestIds?: readonly string[];
  readonly inputQueueError?: unknown;
  readonly moreNodes?: boolean;
  readonly hasMore: boolean;
  readonly moreRequests: boolean;
}

export const emptyThreadView: ThreadViewState = {
  entries: [],
  requests: [],
  runQueue: [],
  inputQueue: null,
  synchronized: false,
  hasMore: false,
  moreRequests: false,
};

export interface ThreadViewSource {
  /** Read around a link or a search result, or close it and return to the live tail. */
  readMessageContext?(ask: ContextRead, wanted?: () => boolean): Promise<boolean>;
  getSnapshot(): ThreadViewState;
  subscribe(listener: () => void): () => void;
}

type Overlay = "requests" | "tools" | "nodes";
type RequestSummaries = NonNullable<
  ReturnType<ObservedDetail["transcript"]["getSnapshot"]>["snapshot"]
>["pendingRequests"];

const maxEarlierPagesPerClick = 10;
const maxTargetedEarlierPages = 50;
const maxDeferredWorkPages = 50;

export class TranscriptBodies {
  readonly #entries = new Map<string, { value: TranscriptItemResult; size: number }>();
  readonly #listeners = new Set<() => void>();

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  peek(key: string, revision: string) {
    const value = this.#entries.get(key)?.value;
    return value?.item.revision === revision ? value : undefined;
  }

  #bytes = 0;

  get(key: string, revision: string) {
    const row = this.#entries.get(key);
    if (!row || row.value.item.revision !== revision) return;
    this.#entries.delete(key);
    this.#entries.set(key, row);
    return row.value;
  }

  put(key: string, value: TranscriptItemResult) {
    this.remove(key);
    const size = utf8ByteLength(JSON.stringify(value));
    this.#entries.set(key, { value, size });
    this.#bytes += size;
    for (const id of this.#entries.keys()) {
      if (this.#bytes <= 4 * 1024 * 1024) break;
      this.remove(id);
    }
    for (const listener of this.#listeners) listener();
  }

  remove(key: string) {
    this.#bytes -= this.#entries.get(key)?.size ?? 0;
    if (this.#entries.delete(key)) for (const listener of this.#listeners) listener();
  }

  clear() {
    this.#entries.clear();
    this.#bytes = 0;
    for (const listener of this.#listeners) listener();
  }
}

/** A reader may have walked all the way back already. Keep the reveal local to the hit,
 * even if a single turn spans thousands of rows. A chat page with gaps needs the Host. */
function loadedContext(state: TranscriptState, messageId: string) {
  const { historyIds, items, cursorScope } = state;
  if (!cursorScope || state.chatFrom || !state.through) return;
  const at = historyIds.findIndex((id) => {
    const row = items.get(id);
    return row?.kind === "message" && row.messageId === messageId;
  });
  if (at < 0) return;
  const start = Math.max(0, at - 25);
  const rows = historyIds.slice(start, at + 26).map((id) => items.get(id)!);
  if (rows.some((row) => "deferredWork" in row && row.deferredWork)) return;
  const runIds = new Set(rows.map((row) => row.runId));
  const runs = [...items.values()].filter((row) => row.kind === "run" && runIds.has(row.runId));
  const cursor = (row: TranscriptItem) => ({
    ...cursorScope!,
    beforeId: row.id,
    beforePosition: row.position,
  });
  return {
    kind: "page" as const,
    ...cursorScope,
    revision: state.through,
    items: rows,
    runs,
    hasMore: start > 0 || !!state.snapshot?.nextBefore,
    nextBefore: start ? cursor(rows[0]!) : (state.snapshot?.nextBefore ?? null),
    nextAfter: start + rows.length < historyIds.length ? cursor(rows.at(-1)!) : null,
  };
}

export class ScopedThreadReader implements ThreadViewSource {
  readonly #detail: ObservedDetail;
  readonly #rpc: HostApiClient;
  readonly #bodies: TranscriptBodies;
  readonly #release: () => void;
  readonly #listeners = new Set<() => void>();
  readonly #cards = new WeakMap<TranscriptItem, TranscriptEntry | undefined>();
  readonly #liveCards = new WeakMap<TranscriptItem, TranscriptEntry | undefined>();
  /** Every read that installs into the detail: fenced by its generation and repair count. */
  readonly #reads: FencedReads;
  /** Deferred work being read now, by its anchor: whoever asks for it meanwhile shares that read. */
  readonly #work = new Map<string, Promise<boolean>>();
  /** Overlay pages the person loaded past the cut; a repair reads them again to this depth. */
  readonly #overlayDepth = new Map<Overlay, number>();
  readonly #overlayLoaded = new Map<Overlay, { epoch: string; pages: number; restart?: true }>();
  #repairs = 0;
  #toolsCut: string | undefined;
  /** The queue cut a tail read filled: it is read once per queue revision and repair. */
  #queueFilled: string | undefined;
  #queueFailure: { cut: string; error: unknown } | undefined;
  #requestCut: RequestSummaries | undefined;
  readonly #reviewedRevisions = new Map<string, string>();
  #rows: ReadonlyMap<string, TranscriptItem> | undefined;
  #messageContext: TranscriptState["messageContext"];
  #liveRows: ReadonlyMap<string, TranscriptItem> | undefined;
  #durableIds: string[] = [];
  #durableEntries: TranscriptEntry[] = [];
  #queueRows: unknown;
  #requestGeneration = 0;
  #bodyGeneration = 0;
  #earlierCall = 0;
  #activeTarget: string | undefined;
  #view: ThreadViewState = emptyThreadView;

  constructor(detail: ObservedDetail, rpc: HostApiClient, bodies: TranscriptBodies, listen = true) {
    this.#detail = detail;
    this.#rpc = rpc;
    this.#bodies = bodies;
    this.#reads = new FencedReads({ epoch: () => readEpoch(detail.transcript.getSnapshot()) });
    // Node progress is not merged here: each row reads its own from the item text store.
    const unsubscribe = listen ? detail.transcript.subscribe(() => this.#update()) : undefined;
    this.#release = () => unsubscribe?.();
    if (listen) this.#update();
  }

  getSnapshot = () => this.#view;
  #disposed = false;

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** The scope this reader projects; a reader is reused for as long as the stream keeps it. */
  get detail() {
    return this.#detail;
  }

  /**
   * The task is no longer shown: what its reads were doing is given up, as on dispose, but the
   * projection stays, so showing the task again draws its rows in the first frame.
   */
  park() {
    this.#work.clear();
    this.#reads.stopAll();
    this.#toolsCut = undefined;
  }

  dispose() {
    this.#disposed = true;
    this.#work.clear();
    this.#reads.dispose();
    this.#release();
    this.#listeners.clear();
  }

  #publish(view: ThreadViewState) {
    this.#view = view;
    for (const listener of this.#listeners) listener();
  }

  #update() {
    const state = this.#detail.transcript.getSnapshot();
    const savedStateRead = this.#detail.saved === "read" || state.snapshot !== null;
    const changed = this.#rows !== state.items;
    if (changed || this.#bodyGeneration !== state.generation) {
      for (const [id, item] of this.#rows ?? [])
        if (this.#bodyGeneration !== state.generation || state.items.get(id) !== item)
          this.#bodies.remove(this.#bodyKey(id, this.#bodyGeneration));
      this.#bodyGeneration = state.generation;
    }
    if (changed) {
      this.#rows = state.items;
      this.#durableIds = [];
      this.#durableEntries = [];
      for (const id of placeRunCards(state)) {
        const item = state.items.get(id)!;
        if (!this.#cards.has(item)) this.#cards.set(item, transcriptCard(item));
        const entry = this.#cards.get(item);
        if (!entry) continue;
        this.#durableIds.push(id);
        this.#durableEntries.push(entry);
      }
    }
    let messageContext = this.#view.messageContext;
    const context = state.messageContext;
    if (context !== this.#messageContext) {
      this.#messageContext = context;
      messageContext = context && {
        messageId: context.messageId,
        earlier: context.before !== null,
        later: context.after !== null,
        entries: placeRunCards({ ...context, activeIds: new Set() }).flatMap(
          (id) => transcriptCard(context.items.get(id)!) ?? [],
        ),
      };
    }
    let entries = this.#view.entries;
    if (changed || this.#liveRows !== state.liveItems) {
      this.#liveRows = state.liveItems;
      entries = withLiveItems(state, this.#durableIds, this.#durableEntries, (item) => {
        if (!this.#liveCards.has(item))
          this.#liveCards.set(item, transcriptCard(item, undefined, true));
        return this.#liveCards.get(item);
      });
    }
    const queue = state.synchronized ? state.snapshot?.queue : undefined;
    let runQueue = this.#view.runQueue;
    if (queue !== this.#queueRows) {
      this.#queueRows = queue;
      runQueue =
        queue?.runs.flatMap((run) => {
          if (
            run.status !== "queued" &&
            run.status !== "starting" &&
            run.status !== "running" &&
            run.status !== "waiting"
          )
            return [];
          return [
            {
              id: run.id,
              status: run.status,
              ...(run.startHoldReason ? { startHoldReason: run.startHoldReason } : {}),
              createdAt: run.createdAt ?? state.snapshot!.thread.askedAt,
              threadId: this.#detail.scope.threadId,
              runOrdinal: run.runOrdinal ?? 0,
            },
          ];
        }) ?? [];
    }
    const inputQueue = state.inputQueue;
    const hasMore = state.snapshot?.nextBefore != null;
    const moreRequests = state.synchronized && state.snapshot?.overlayCursors?.requests != null;
    // The stream carries every live tool. Complete the same set on a snapshot or resume,
    // including older calls outside the history window. Paging is internal to this read.
    if (
      state.snapshot?.overlayCursors?.tools &&
      this.#observed() &&
      this.#toolsCut !== readEpoch(state) &&
      !this.#reads.busy("overlay:tools")
    ) {
      this.#toolsCut = readEpoch(state);
      void this.#requestOverlays("tools", true).catch(() => undefined);
    }
    const moreNodes = state.synchronized && state.snapshot?.overlayCursors?.nodes != null;
    const pending = state.snapshot?.pendingRequests;
    const inputQueueError =
      this.#queueFailure?.cut === queueCut(state) ? this.#queueFailure.error : undefined;
    const requestChanged =
      pending !== this.#requestCut ||
      (state.synchronized && this.#requestGeneration !== state.generation);
    if (requestChanged) {
      this.#requestCut = pending;
      if (this.#requestGeneration !== state.generation || !state.synchronized)
        this.#reviewedRevisions.clear();
      if (state.synchronized) this.#requestGeneration = state.generation;
      this.#reads.changed("requests");
      // A read in flight just runs again, under the same fairness as every key: a new request
      // here would count as someone waiting and skip the wait for quiet.
      if (state.synchronized && pending?.length && !this.#reads.busy("requests"))
        void this.#reads
          .request("requests", (read) => this.#readRequests(read), { observed: this.#observed })
          .catch(() => undefined);
    }
    if (
      state.synchronized &&
      this.#detail.scope.kind === "thread" &&
      missingQueueEntries(state) &&
      inputQueueError === undefined &&
      this.#queueFilled !== queueCut(state) &&
      !this.#reads.busy("queue")
    )
      void this.queue().catch(() => undefined);
    if (state.synchronized && state.repairs !== this.#repairs) {
      this.#repairs = state.repairs;
      this.#afterRepair();
    } else if (!state.synchronized) this.#repairs = state.repairs;
    const requests = !state.synchronized
      ? emptyThreadView.requests
      : requestChanged
        ? this.#view.requests.filter((request) =>
            pending?.some(
              ({ id, revision }) =>
                id === request.id && revision === this.#reviewedRevisions.get(id),
            ),
          )
        : this.#view.requests;
    if (
      messageContext !== this.#view.messageContext ||
      entries !== this.#view.entries ||
      requests !== this.#view.requests ||
      runQueue !== this.#view.runQueue ||
      hasMore !== this.#view.hasMore ||
      moreRequests !== this.#view.moreRequests ||
      moreNodes !== this.#view.moreNodes ||
      requestChanged ||
      state.generation !== this.#view.generation ||
      state.repairs !== this.#view.repairs ||
      state.cuts !== this.#view.cuts ||
      inputQueueError !== this.#view.inputQueueError ||
      inputQueue !== this.#view.inputQueue ||
      savedStateRead !== this.#view.savedStateRead ||
      state.synchronized !== this.#view.synchronized
    ) {
      this.#publish({
        messageContext,
        entries,
        requests,
        runQueue,
        inputQueue,
        hasMore,
        moreRequests,
        moreNodes,
        pendingRequestIds:
          requestChanged || !state.synchronized
            ? (pending?.map(({ id }) => id) ?? [])
            : (this.#view.pendingRequestIds ?? []),
        generation: state.generation,
        repairs: state.repairs,
        cuts: state.cuts,
        inputQueueError,
        savedStateRead,
        synchronized: state.synchronized,
      });
    }
  }

  /** The scope is subscribed and its cut current: reads may run and install. */
  readonly #observed = () => {
    const controller = this.#detail.controller;
    return (
      controller !== undefined &&
      !controller.signal.aborted &&
      this.#detail.transcript.getSnapshot().synchronized
    );
  };

  /** Reads the full Requests behind the pending summaries this cut holds. */
  async #readRequests(read: FencedRead) {
    const state = this.#detail.transcript.getSnapshot();
    const pending = state.snapshot?.pendingRequests ?? [];
    const { threadId } = this.#detail.scope;
    const held = new Map(this.#view.requests.map((request) => [request.id, request]));
    const missing = pending.filter(
      ({ id, revision }) => !held.has(id) || revision !== this.#reviewedRevisions.get(id),
    );
    if (!missing.length) return;
    const reads = [];
    for (let i = 0; i < missing.length; i += 20) {
      const review = missing.slice(i, i + 20).map(({ id, revision }) => ({ id, revision }));
      reads.push(
        this.#rpc
          ["thread.requests.list"]({ threadId, review }, { signal: read.signal })
          .then((result) => ({ review, result })),
      );
    }
    const results = await Promise.all(reads);
    if (!read.current()) return;
    const requests = new Map<string, RequestView>(
      this.#view.requests.map((request) => [request.id, request]),
    );
    for (const { review, result } of results) {
      if (!result.ok || result.data.threadId !== threadId) continue;
      for (const request of result.data.requests)
        if (
          request.status === "pending" &&
          request.originatingThreadId === threadId &&
          review.some(
            ({ id, revision }) =>
              id === request.id && result.data.reviewedRevisions?.[id] === revision,
          )
        )
          requests.set(request.id, {
            ...request,
            reviewedRevision: result.data.reviewedRevisions?.[request.id],
          });
    }
    this.#reviewedRevisions.clear();
    const reviewed = pending.flatMap(({ id, revision }) => {
      const request = requests.get(id);
      if (request?.reviewedRevision !== revision) return [];
      this.#reviewedRevisions.set(id, revision);
      return [request];
    });
    this.#publish({ ...this.#view, requests: reviewed });
    // What could not be read is read again, backing off, while this cut stands.
    const failed = results.find(({ result }) => !result.ok)?.result;
    if (failed && !failed.ok) unwrapRpcResult(failed);
  }

  /** The waiting messages; reads the tail once when the cut had no room for some. */
  async queue(): Promise<PersonalInputQueue> {
    const state = this.#detail.transcript.getSnapshot();
    if (state.synchronized && state.inputQueue && !missingQueueEntries(state))
      return state.inputQueue;
    if (!this.#observed()) throw new Error("This conversation is syncing.");
    await this.#reads.request("queue", (read) => this.#readQueue(read), {
      observed: this.#observed,
    });
    const now = this.#detail.transcript.getSnapshot();
    if (!now.inputQueue) throw new Error("The conversation changed while reading its queue.");
    return now.inputQueue;
  }

  async #readQueue(read: FencedRead) {
    const cut = queueCut(this.#detail.transcript.getSnapshot());
    try {
      const queue = unwrapRpcResult(
        await this.#rpc["thread.inputQueue.get"](
          { threadId: this.#detail.scope.threadId },
          { signal: read.signal },
        ),
      );
      if (!read.current()) return;
      if (queue.threadId !== this.#detail.scope.threadId)
        throw new Error("The Host returned a misaddressed input queue.");
      const state = this.#detail.transcript.getSnapshot();
      // A read the Host answered before the cut this client installed shows a queue since replaced.
      if (
        queue.asOfSequence !== undefined &&
        state.snapshotThrough !== undefined &&
        BigInt(queue.asOfSequence) < BigInt(state.snapshotThrough)
      )
        throw new HostClientRequestError({
          code: "unavailable",
          message: "The input queue was read before the conversation's latest cut.",
          retryable: true,
          status: 503,
        });
      this.#queueFailure = undefined;
      this.#queueFilled = cut;
      this.#detail.transcript.installQueueEntries(queue.items, state.generation);
    } catch (error) {
      if (read.current() && !classifyClientFailure(error).retryable) {
        this.#queueFailure = { cut, error };
        this.#update();
      }
      throw error;
    }
  }

  /**
   * A repair replaced the scope with a fresh live tail cut. Re-read any overlay pages the person
   * had loaded; queue and Requests reread by themselves.
   */
  #afterRepair() {
    for (const [kind, depth] of this.#overlayDepth)
      if (depth > 0) void this.#requestOverlays(kind, true).catch(() => undefined);
  }

  async readMessageContext(ask: ContextRead, wanted?: () => boolean): Promise<boolean> {
    const key = "history:context";
    const transcript = this.#detail.transcript;
    this.#reads.stop(key);
    if (ask === null) {
      transcript.closeMessageContext();
      return true;
    }
    let landed = false;
    await this.#reads.request(
      key,
      async (read) => {
        if (!this.#ready() && (!(await this.#untilObserved(read.signal)) || !read.current()))
          return;
        if (wanted?.() === false) return;
        if (typeof ask === "object" && transcript.selectMessageContext(ask.messageId)) {
          landed = true;
          return;
        }
        const state = transcript.getSnapshot();
        const context = state.messageContext;
        const before = ask === "earlier" ? context?.before : null;
        const after = ask === "later" ? context?.after : null;
        if (typeof ask === "string" && !before && !after) return;
        const token = transcript.beginRead();
        try {
          const page =
            (typeof ask === "object" ? loadedContext(state, ask.messageId) : undefined) ??
            (await this.#page(
              read.signal,
              before ?? null,
              typeof ask === "object" ? { aroundMessageId: ask.messageId } : after ? { after } : {},
            ));
          if (!read.current() || wanted?.() === false) return;
          if (page.kind === "history-reset" && !page.anchorUnavailable) {
            this.#detail.recut();
            return;
          }
          const outcome =
            page.kind === "page" ? transcript.installMessageContext(page, ask, token) : "moved";
          if (outcome === "stale") {
            this.#reads.changed(key);
            return;
          }
          if (outcome !== "installed") {
            throw new HostClientRequestError({
              code: "not_found",
              message: "The requested message is unavailable.",
              status: 404,
            });
          }
          landed = true;
        } finally {
          transcript.endRead(token);
        }
      },
      { observed: () => !this.#disposed, retry: false },
    );
    return landed;
  }

  /**
   * Extends the transcript backward while staying attached to the live tail.
   *
   * Without `throughItemId`: loads earlier pages until at least one turn boundary arrives (or
   * history ends); false when it brought nothing. With `throughItemId`: extends backward until that item (or message id) is
   * loaded, rejecting with `not_found` when the Host no longer holds it.
   */
  loadEarlier(options?: {
    readonly throughItemId?: string | undefined;
    /** Pass over what a chat's own Runs did (`view: "chat"`). */
    readonly chat?: boolean;
  }): Promise<boolean> {
    if (this.#disposed) return Promise.resolve(false);
    // Do not let plain upward scrolling cancel an active targeted jump (e.g., mobile link load).
    if (
      !options?.throughItemId &&
      this.#activeTarget !== undefined &&
      this.#reads.busy("history:earlier")
    )
      return Promise.resolve(false);
    const throughItemId = options?.throughItemId;
    const call = ++this.#earlierCall;
    this.#activeTarget = throughItemId;
    let landed = false;
    return this.#reads
      .request(
        "history:earlier",
        async (read) => {
          if (!this.#ready() && (!(await this.#untilObserved(read.signal)) || !read.current()))
            return;
          landed = await this.#readEarlier(read, throughItemId, options?.chat === true);
        },
        { observed: () => !this.#disposed, retry: false },
      )
      .then(
        () => {
          if (call === this.#earlierCall) this.#activeTarget = undefined;
          return call === this.#earlierCall && landed;
        },
        (error) => {
          if (call === this.#earlierCall) this.#activeTarget = undefined;
          if (call !== this.#earlierCall) return false;
          throw error;
        },
      );
  }

  /** Lets go of the history read for a chat, whose gaps a whole transcript would not show. */
  showWhole() {
    if (this.#disposed) return;
    // A page of it still on its way would bring its gaps back.
    if (this.#activeTarget === undefined) this.#reads.stop("history:earlier");
    this.#detail.transcript.dropChatHistory();
  }

  /** Hydrates all deferred work items folded into `workAnchorId` while staying live-tail-anchored. */
  loadDeferredWork(workAnchorId: string): Promise<boolean> {
    if (this.#disposed) return Promise.resolve(false);
    const key = `work:${workAnchorId}`;
    const running = this.#work.get(workAnchorId);
    // Once the read has ended its answer may be out of date, though its entry is not yet gone.
    if (running && this.#reads.busy(key)) return running;
    let landed = false;
    const reading = this.#reads
      .request(
        key,
        async (read) => {
          if (!this.#ready() && (!(await this.#untilObserved(read.signal)) || !read.current()))
            return;
          landed = await this.#readDeferredWork(read, workAnchorId);
        },
        { observed: () => !this.#disposed, retry: false },
      )
      .then(() => landed)
      .finally(() => {
        if (this.#work.get(workAnchorId) === reading) this.#work.delete(workAnchorId);
      });
    this.#work.set(workAnchorId, reading);
    return reading;
  }

  #ready() {
    return this.#observed() && this.#detail.transcript.getSnapshot().snapshot !== null;
  }

  /** Resolves once the scope is subscribed and its cut current; false when the read ended first. */
  #untilObserved(signal: AbortSignal) {
    return new Promise<boolean>((resolve) => {
      const check = () => {
        if (signal.aborted) finish(false);
        else if (this.#ready()) finish(true);
      };
      const finish = (observed: boolean) => {
        unsubscribe();
        signal.removeEventListener("abort", check);
        resolve(observed);
      };
      const unsubscribe = this.#detail.transcript.subscribe(check);
      signal.addEventListener("abort", check);
      check();
    });
  }

  async #readEarlier(
    read: FencedRead,
    throughItemId: string | undefined,
    chat: boolean,
  ): Promise<boolean> {
    const transcript = this.#detail.transcript;
    const maxPages = throughItemId ? maxTargetedEarlierPages : maxEarlierPagesPerClick;
    const unavailable = () =>
      new HostClientRequestError({
        code: "not_found",
        message: "The requested message is unavailable.",
        status: 404,
      });

    for (let pages = 0; pages < maxPages;) {
      if (!read.current()) return false;
      const state = transcript.getSnapshot();
      const snapshot = state.snapshot;
      if (!snapshot) return false;
      if (throughItemId && holdsTarget(state.items.values(), throughItemId)) return true;
      // It may be in what pages read for a chat passed over: read back from before the first one.
      if (throughItemId && state.chatFrom) {
        transcript.dropChatHistory();
        continue;
      }
      const before = snapshot.nextBefore;
      if (!before) {
        if (throughItemId) throw unavailable();
        return pages > 0;
      }
      const token = transcript.beginRead();
      try {
        const page = await this.#page(read.signal, before, {
          acceptDeferredWork: true,
          ...(throughItemId
            ? { throughItemId, limit: 100 }
            : chat
              ? { view: "chat" as const }
              : {}),
        });
        if (!read.current()) return false;
        if (page.kind === "history-reset") {
          if (page.anchorUnavailable && throughItemId) throw unavailable();
          this.#detail.recut();
          return false;
        }
        const outcome = transcript.installPage(
          page,
          state.generation,
          { mode: "earlier", from: before, ...(chat && !throughItemId ? { chat: true } : {}) },
          token,
        );
        if (outcome === "stale") {
          this.#reads.changed("history:earlier");
          return false;
        }
        if (outcome === "moved") continue;
        const afterInstall = transcript.getSnapshot();
        for (const item of page.items) {
          const current = afterInstall.items.get(item.id);
          if (finalizedItemText(current)) this.#detail.text.finishItem(item.id);
        }
        pages += 1;
        if (throughItemId) {
          if (holdsTarget(afterInstall.items.values(), throughItemId)) return true;
          if (!page.hasMore || !page.nextBefore) throw unavailable();
          if (sameCursor(page.nextBefore, before))
            throw new Error("History pagination did not advance.");
          continue;
        }
        if (!page.hasMore || !page.nextBefore || page.items.some((item) => item.isTurnStart))
          return true;
        if (sameCursor(page.nextBefore, before)) return false;
      } finally {
        transcript.endRead(token);
      }
    }
    if (throughItemId) {
      if (holdsTarget(transcript.getSnapshot().items.values(), throughItemId)) return true;
      if (transcript.getSnapshot().snapshot?.nextBefore)
        throw new HostClientRequestError({
          code: "unavailable",
          message: "The requested message is too far back to load in one jump.",
          status: 503,
        });
      throw unavailable();
    }
    return true;
  }

  async #readDeferredWork(read: FencedRead, workAnchorId: string): Promise<boolean> {
    const transcript = this.#detail.transcript;
    let before: TranscriptOrderCursor | null = this.#deferredWorkUpperBound(workAnchorId);
    for (let pages = 0; pages < maxDeferredWorkPages;) {
      if (!read.current()) return false;
      const state = transcript.getSnapshot();
      const anchor = state.items.get(workAnchorId);
      if (!anchor) return false;
      if (
        (anchor.kind !== "tool" && anchor.kind !== "reasoning") ||
        anchor.deferredWork === undefined
      )
        return true;
      const token = transcript.beginRead();
      try {
        const page = await this.#page(read.signal, before, {
          view: "work",
          workAnchorId,
          limit: 100,
        });
        if (!read.current()) return false;
        if (page.kind === "history-reset") {
          if (!page.anchorUnavailable) this.#detail.recut();
          return false;
        }
        const outcome = transcript.installDeferredWorkPage(
          page,
          state.generation,
          workAnchorId,
          token,
        );
        if (outcome === "stale") {
          this.#reads.changed(`work:${workAnchorId}`);
          return false;
        }
        if (outcome === "moved") return false;
        const afterInstall = transcript.getSnapshot();
        for (const item of page.items) {
          const current = afterInstall.items.get(item.id);
          if (finalizedItemText(current)) this.#detail.text.finishItem(item.id);
        }
        pages += 1;
        if (!page.hasMore || !page.nextBefore) return true;
        if (before && sameCursor(page.nextBefore, before))
          throw new Error("Deferred work pagination did not advance.");
        before = page.nextBefore;
      } finally {
        transcript.endRead(token);
      }
    }
    return false;
  }

  /**
   * When a partial fold was bounded by an already-loaded tool/reasoning row of the same Run,
   * start `view: "work"` strictly before that row so hydration does not re-fetch already-loaded
   * steps.
   */
  #deferredWorkUpperBound(workAnchorId: string): TranscriptOrderCursor | null {
    const state = this.#detail.transcript.getSnapshot();
    const anchor = state.items.get(workAnchorId);
    if (!anchor?.runId) return null;
    const index = state.historyIds.indexOf(workAnchorId);
    if (index < 0 || index + 1 >= state.historyIds.length) return null;
    const next = state.items.get(state.historyIds[index + 1]!);
    if (!next || next.runId !== anchor.runId || (next.kind !== "tool" && next.kind !== "reasoning"))
      return null;
    const identity = this.#detail.identity();
    if (!identity) return null;
    const { scope } = this.#detail;
    return {
      deploymentId: identity.deploymentId,
      viewerId: identity.viewerId,
      epoch: identity.epoch,
      threadId: scope.threadId,
      nodeId: scope.kind === "node" ? scope.nodeId : null,
      beforeId: next.id,
      beforePosition: next.position,
    };
  }

  async #page(
    signal: AbortSignal,
    before: TranscriptOrderCursor | null,
    options?: {
      readonly aroundMessageId?: string;
      readonly after?: TranscriptOrderCursor;
      readonly acceptDeferredWork?: boolean;
      readonly throughItemId?: string;
      readonly view?: "work" | "chat";
      readonly workAnchorId?: string;
      readonly limit?: number;
    },
  ) {
    const scope = this.#detail.scope;
    const query = {
      threadId: scope.threadId,
      ...(before ? { before } : {}),
      ...(options?.after ? { after: options.after } : {}),
      ...(options?.aroundMessageId ? { aroundMessageId: options.aroundMessageId } : {}),
      ...(options?.acceptDeferredWork ? { acceptDeferredWork: true } : {}),
      ...(options?.throughItemId ? { throughItemId: options.throughItemId } : {}),
      ...(options?.view ? { view: options.view } : {}),
      ...(options?.workAnchorId ? { workAnchorId: options.workAnchorId } : {}),
      ...(options?.limit ? { limit: options.limit } : {}),
    };
    const result =
      scope.kind === "node"
        ? await this.#rpc["node.items.page"]({ ...query, nodeId: scope.nodeId }, { signal })
        : await this.#rpc["thread.items.page"](query, { signal });
    const page = unwrapRpcResult(result);
    if (page.kind === "page") {
      const nodeId = scope.kind === "node" ? scope.nodeId : null;
      const expected =
        before ?? options?.after ?? this.#detail.transcript.getSnapshot().cursorScope;
      const last = page.items.at(-1);
      const after = page.nextAfter;
      const boundary = page.nextBefore;
      const first = page.items[0];
      if (
        (after &&
          (!last ||
            after.threadId !== scope.threadId ||
            after.nodeId !== nodeId ||
            after.beforeId !== last.id ||
            after.beforePosition !== last.position ||
            (expected &&
              (after.viewerId !== expected.viewerId ||
                after.epoch !== expected.epoch ||
                after.deploymentId !== expected.deploymentId)))) ||
        page.threadId !== scope.threadId ||
        page.nodeId !== nodeId ||
        page.items.some((item, i) => {
          const prior = page.items[i - 1];
          return (
            item.nodeId !== nodeId ||
            BigInt(item.revision) > BigInt(page.revision) ||
            (prior &&
              (BigInt(prior.position) > BigInt(item.position) ||
                (prior.position === item.position && prior.id >= item.id)))
          );
        }) ||
        new Set(page.items.map(({ id }) => id)).size !== page.items.length ||
        (page.runs ?? []).some(
          (run) =>
            run.kind !== "run" ||
            run.nodeId !== nodeId ||
            BigInt(run.revision) > BigInt(page.revision),
        ) ||
        (boundary &&
          (!first ||
            boundary.threadId !== scope.threadId ||
            boundary.nodeId !== nodeId ||
            boundary.beforeId !== first.id ||
            boundary.beforePosition !== first.position ||
            (expected &&
              (boundary.viewerId !== expected.viewerId ||
                boundary.epoch !== expected.epoch ||
                boundary.deploymentId !== expected.deploymentId))))
      )
        throw new Error("The Host returned a history page for the wrong scope or cut.");
    }
    return page;
  }

  /** Loads one more page of `kind`; a repair reads the pages loaded so far again. */
  async loadMoreOverlays(kind: "requests" | "nodes"): Promise<void> {
    const state = this.#detail.transcript.getSnapshot();
    if (!this.#observed() || !state.snapshot?.overlayCursors?.[kind]) return;
    const loaded = this.#overlayLoaded.get(kind);
    const pages = loaded?.epoch === readEpoch(state) ? loaded.pages : 0;
    this.#overlayDepth.set(kind, Math.max(this.#overlayDepth.get(kind) ?? 0, pages + 1));
    await this.#requestOverlays(kind, false);
  }

  #requestOverlays(kind: Overlay, retry: boolean) {
    return this.#reads.request(`overlay:${kind}`, (read) => this.#readOverlays(read, kind), {
      observed: this.#observed,
      retry,
    });
  }

  /** Complete live tools and restore the requested depth of other overlays. */
  async #readOverlays(read: FencedRead, kind: Overlay) {
    const { scope } = this.#detail;
    const nodeId = scope.kind === "node" ? scope.nodeId : null;
    const epoch = readEpoch(this.#detail.transcript.getSnapshot());
    for (;;) {
      const state = this.#detail.transcript.getSnapshot();
      const loaded = this.#overlayLoaded.get(kind);
      const pages = loaded?.epoch === epoch ? loaded.pages : 0;
      const next = state.snapshot?.overlayCursors?.[kind];
      if (!next || (kind !== "tools" && pages >= (this.#overlayDepth.get(kind) ?? 0))) return;
      const cursor = loaded?.epoch === epoch && loaded.restart ? undefined : next;
      const token = this.#detail.transcript.beginRead();
      try {
        const result = await this.#rpc["thread.overlays.page"](
          {
            threadId: scope.threadId,
            ...(nodeId ? { nodeId } : {}),
            kind,
            ...(cursor ? { cursor } : {}),
            ...(state.through ? { expectedRevision: state.through } : {}),
          },
          { signal: read.signal },
        );
        if (!read.current()) return;
        // If the Host invalidated a cursor, start at the new first page and continue
        // to the requested depth. FencedReads coalesces repeated resets under churn.
        if (cursor && !result.ok && result.error.code === "conflict") {
          this.#overlayLoaded.set(kind, { epoch, pages: 0, restart: true });
          return this.#reads.changed(`overlay:${kind}`);
        }
        const page = unwrapRpcResult(result);
        if (
          page.threadId !== scope.threadId ||
          page.nodeId !== nodeId ||
          page.kind !== kind ||
          page.entries.some(
            (entry) =>
              BigInt(entry.revision) > BigInt(page.revision) ||
              (kind === "requests"
                ? "position" in entry ||
                  entry.threadId !== scope.threadId ||
                  entry.status !== "pending"
                : !("position" in entry) ||
                  entry.nodeId !== nodeId ||
                  entry.kind !== (kind === "tools" ? "tool" : "node")),
          ) ||
          (page.next !== null && (page.next === cursor || page.entries.length === 0))
        )
          throw new Error("The Host returned an overlay page for the wrong scope or cut.");
        // A refused install leaves the depth unread: the key runs again rather than settling.
        if (!this.#detail.transcript.installOverlays(kind, page, state.generation, token))
          return this.#reads.changed(`overlay:${kind}`);
        this.#overlayLoaded.set(kind, { epoch, pages: cursor ? pages + 1 : 0 });
      } finally {
        this.#detail.transcript.endRead(token);
      }
    }
  }

  #bodyKey(itemId: string, generation = this.#detail.transcript.getSnapshot().generation) {
    return transcriptBodyKey(this.#detail.scope, generation, itemId);
  }

  async body(itemId: string) {
    const { scope, controller } = this.#detail;
    const state = this.#detail.transcript.getSnapshot();
    const item = state.items.get(itemId) ?? state.messageContext?.items.get(itemId);
    if (!controller || !state.synchronized || !item) return;
    const key = this.#bodyKey(itemId);
    const cached = this.#bodies.get(key, item.revision);
    if (cached) return cached;
    const value = unwrapRpcResult(
      await this.#rpc["transcript.item.get"](
        {
          threadId: scope.threadId,
          ...(scope.kind === "node" ? { nodeId: scope.nodeId } : {}),
          itemId,
          expectedRevision: item.revision,
        },
        { signal: controller.signal },
      ),
    );
    const current = this.#detail.transcript.getSnapshot();
    if (
      controller.signal.aborted ||
      state.generation !== current.generation ||
      (current.items.get(itemId) ?? current.messageContext?.items.get(itemId)) !== item ||
      value.threadId !== scope.threadId ||
      value.nodeId !== item.nodeId ||
      value.item.id !== itemId ||
      value.item.revision !== item.revision ||
      value.item.kind !== item.kind ||
      value.item.nodeId !== item.nodeId ||
      value.item.runId !== item.runId ||
      value.item.attemptId !== item.attemptId ||
      !(value.body === null ? value.truncated : matchesBody(item, value.body)) ||
      (value.body?.kind === "message" && value.body.message.threadId !== scope.threadId)
    )
      return;
    this.#bodies.put(key, value);
    return value;
  }
}

/** A detail's read epoch: a new subscription or a repair starts a new one. */
function readEpoch(state: TranscriptState) {
  return `${state.generation}:${state.repairs}`;
}

function queueCut(state: TranscriptState) {
  return `${state.generation}:${state.repairs}:${state.snapshot?.queue?.revision ?? ""}`;
}

function missingQueueEntries(state: TranscriptState) {
  const inputs = state.snapshot?.queue?.inputs;
  return !!inputs && inputs.some((id) => !state.queueEntries.has(id));
}

function matchesBody(item: TranscriptItem, body: NonNullable<TranscriptItemResult["body"]>) {
  switch (item.kind) {
    case "message":
      return body.kind === "message" && body.message.id === item.messageId;
    case "node-message":
    case "reasoning":
      return body.kind === "text";
    case "node":
      return body.kind === "node" && body.node.id === item.executionNodeId;
    case "tool":
      return body.kind === "tool";
    case "run":
      return body.kind === "run" && body.run.id === item.runId;
    case "assignment":
      return body.kind === "assignment" && body.assignment.id === item.delegationId;
    case "place":
      return body.kind === "place";
    case "request":
    case "plugin":
    default:
      return false;
  }
}

export function transcriptBodyKey(
  scope: ObservedDetail["scope"],
  generation: number,
  itemId: string,
) {
  return JSON.stringify([
    scope.threadId,
    scope.kind === "node" ? scope.nodeId : null,
    generation,
    itemId,
  ]);
}

function holdsTarget(items: Iterable<TranscriptItem>, target: string) {
  for (const item of items)
    if (item.id === target || (item.kind === "message" && item.messageId === target)) return true;
  return false;
}

function sameCursor(
  a: Pick<TranscriptOrderCursor, "beforeId" | "beforePosition">,
  b: Pick<TranscriptOrderCursor, "beforeId" | "beforePosition">,
) {
  return a.beforeId === b.beforeId && a.beforePosition === b.beforePosition;
}
