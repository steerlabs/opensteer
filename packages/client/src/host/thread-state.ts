import { compareSequence, type Sequence } from "@opensteer/core";
import type { ThreadSummary } from "./client.js";
import { reconcileTaskWork, type SequencedTaskWork } from "./task-work-state.js";

const unloadedThreadLimit = 128;

// Only these facts follow a task across readers. Request counts and previews belong
// to the view that read them. Execution settings come from the full Thread itself.
const fields = [
  "title",
  "askedAt",
  "icon",
  "color",
  "folder",
  "chat",
  "pinned",
  "orderKey",
  "groupId",
  "doneAt",
  "doneReason",
  "latestRunCompletedAt",
  "latestDirectMessageAt",
  "markedUnreadAt",
  "snoozedUntil",
  "status",
  "inputQueuePaused",
  "returnHint",
  "endedOrigin",
  "forkedFrom",
  "backgroundWork",
  "taskList",
  "context",
  "nextExecution",
  "retry",
  "revision",
  "originConnectionId",
  "runQueued",
  "personWaiting",
  "latestRunStatus",
  "queuedForAgent",
  "runStartHoldReason",
  "failureCode",
  "failureProviderCode",
  "usageLimitResetAt",
  "limitRecovery",
] as const satisfies readonly (keyof ThreadSummary)[];

type Field = (typeof fields)[number];
export type ThreadView = Partial<
  Pick<ThreadSummary, Field | "lastVisitedAt" | "work" | "updatedAt">
>;

// Read presence before the summary supplies defaults for an older Home.
type CompactRow = {
  readonly icon?: ThreadSummary["icon"] | undefined;
  readonly color?: ThreadSummary["color"] | undefined;
  readonly inputQueuePaused?: boolean | undefined;
  readonly retry?: ThreadSummary["retry"];
};

type Accepted = {
  readonly sequence: Sequence;
  readonly supplied: ReadonlySet<Field>;
  readonly compact: boolean;
  readonly view: ThreadView;
  readonly work: SequencedTaskWork<ThreadSummary["work"]> | undefined;
};

export class ThreadStateProjection {
  readonly #loaded = new Map<string, Accepted>();
  readonly #unloaded = new Map<string, Accepted>();

  reconcile(
    summary: ThreadSummary,
    sequence: Sequence,
    current?: ThreadSummary,
    source?: CompactRow | { readonly thread: Pick<CompactRow, "color"> },
    workSequence?: Sequence,
  ): ThreadSummary {
    const { id } = summary;
    const prior = this.#loaded.get(id) ?? this.#unloaded.get(id);
    const order = prior ? compareSequence(sequence, prior.sequence) : 1;
    const compact = source !== undefined && !("thread" in source);
    const view: ThreadView = { ...prior?.view };
    let onlyCompact = prior?.compact ?? false;
    const supplied = new Set<Field>(order <= 0 ? prior?.supplied : undefined);
    if (order >= 0) {
      const values = !source
        ? summary
        : "thread" in source
          ? {
              ...summary,
              color: source.thread.color,
              // Task pages omit null optional timestamps to stay within the page budget.
              ...("lastReply" in source
                ? {
                    markedUnreadAt: summary.markedUnreadAt ?? null,
                    snoozedUntil: summary.snoozedUntil ?? null,
                  }
                : {}),
            }
          : {
              ...summary,
              icon: source.icon,
              color: source.color,
              inputQueuePaused: source.inputQueuePaused,
              retry: source.retry,
            };
      // At one revision the reply and push fill each other's gaps. A full
      // Thread can also replace values seen only in a compact row.
      const preferFull = onlyCompact && !compact;
      onlyCompact = compact && (order > 0 || onlyCompact);
      for (const key of fields) {
        // Before Done reasons existed, every supplied Done time meant a person's choice.
        const value =
          key === "doneReason" && values.doneAt !== undefined
            ? (values.doneReason ?? null)
            : values[key];
        if (value === undefined || (supplied.has(key) && !preferFull)) continue;
        Reflect.set(view, key, value);
        supplied.add(key);
      }
    }
    // A task may finish work without a new row revision. Even a stale detail
    // can carry the newest cut of the work feed.
    const work =
      workSequence === undefined
        ? prior?.work
        : reconcileTaskWork(prior?.work, { value: summary.work, sequence: workSequence });
    if (work) view.work = work.value;
    for (const at of [summary.updatedAt, current?.updatedAt]) {
      if (at && at > (view.updatedAt ?? "")) view.updatedAt = at;
    }
    this.#unloaded.delete(id);
    this.#loaded.set(id, {
      sequence: prior && order < 0 ? prior.sequence : sequence,
      compact: onlyCompact,
      view,
      supplied,
      work,
    });
    return { ...summary, ...view };
  }

  view(thread: ThreadSummary): ThreadView {
    return this.#loaded.get(thread.id)?.view ?? this.#unloaded.get(thread.id)?.view ?? {};
  }

  retainLoaded(threads: readonly ThreadSummary[]): void {
    const ids = new Set(threads.map(({ id }) => id));
    for (const [id, state] of this.#loaded) {
      if (ids.has(id)) continue;
      this.#loaded.delete(id);
      this.#unloaded.set(id, state);
    }
    for (const id of ids) {
      const state = this.#unloaded.get(id);
      if (!state) continue;
      this.#unloaded.delete(id);
      this.#loaded.set(id, state);
    }
    while (this.#unloaded.size > unloadedThreadLimit)
      this.#unloaded.delete(this.#unloaded.keys().next().value!);
  }

  forget(threadId: string) {
    this.#loaded.delete(threadId);
    this.#unloaded.delete(threadId);
  }

  clear(): void {
    this.#loaded.clear();
    this.#unloaded.clear();
  }
}
