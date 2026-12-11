import type { AgentActivityPage } from "./agent-view.js";
import { SerialReads } from "./serial-reads.js";

/** What a connected agent's view has read of its history (`connections.activity`). */
export interface AgentHistoryRead {
  /** Every page read so far, newest first. Undefined until the first read lands; null when it failed. */
  readonly page: AgentActivityPage | null | undefined;
  /** An earlier page is being read. */
  readonly loadingMore: boolean;
  /** The first read, or the last earlier page, could not be read. */
  readonly failed: boolean;
}

const newestFirst = <T extends { readonly id: string; readonly createdAt: string }>(
  items: readonly T[],
): T[] => {
  const byId = new Map<string, T>();
  for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
  return [...byId.values()].sort(
    (left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id.localeCompare(left.id),
  );
};

/** Two pages as one: each item once, the first page's copy where both hold it, newest first. */
function joinPages(
  first: AgentActivityPage,
  second: AgentActivityPage,
  nextBefore: string | null,
): AgentActivityPage {
  return {
    operations: newestFirst([...first.operations, ...second.operations]),
    commands: newestFirst([...first.commands, ...second.commands]),
    nextBefore,
  };
}

/**
 * The newest page read again, laid over what is held. When it reaches what is held (it is the
 * whole history, or holds an operation already read) the two are one span and what is held keeps
 * its cursor. When it does not, more work came than one page while nobody read: what is held no
 * longer joins it, so the newest page stands alone with its own cursor, and Show earlier reads
 * the rest from there rather than skip it.
 */
export function layNewestPage(
  held: AgentActivityPage,
  newest: AgentActivityPage,
): AgentActivityPage {
  const read = new Set(held.operations.map(({ id }) => id));
  const reaches = newest.nextBefore === null || newest.operations.some(({ id }) => read.has(id));
  return reaches ? joinPages(newest, held, held.nextBefore) : newest;
}

/**
 * One connected agent's history, read by one reader. It reads the newest page when opened, again
 * whenever the agent's live `epoch:activity` moves (`moved`), and an earlier page when the person
 * asks (`showEarlier`). One read flies at a time: a move while one flies reads once more when it
 * lands, so an agent that keeps working never starves its view, and each result is laid over
 * what is held when it lands, never over what was held when it began.
 */
export class AgentHistoryReader {
  #read: AgentHistoryRead = { page: undefined, loadingMore: false, failed: false };
  readonly #listeners = new Set<() => void>();
  readonly #reads: SerialReads<"newest" | "earlier">;
  /** The live revision last seen; undefined until the first is told. */
  #revision: string | null | undefined;

  constructor(read: (before: string | null, signal: AbortSignal) => Promise<AgentActivityPage>) {
    this.#reads = new SerialReads(async (kind, signal) => {
      if (kind === "newest") {
        try {
          const newest = await read(null, signal);
          if (signal.aborted) return;
          this.#set((held) => ({
            ...held,
            page: held.page ? layNewestPage(held.page, newest) : newest,
            failed: false,
          }));
        } catch {
          if (signal.aborted) return;
          // What is held stays; the agent's next move reads again.
          this.#set((held) => (held.page ? held : { ...held, page: null, failed: true }));
        }
        return;
      }
      const before = this.#read.page?.nextBefore;
      if (!before) return this.#set((held) => ({ ...held, loadingMore: false }));
      try {
        const earlier = await read(before, signal);
        if (signal.aborted) return;
        this.#set((held) =>
          held.page
            ? {
                page: joinPages(held.page, earlier, earlier.nextBefore),
                loadingMore: false,
                failed: false,
              }
            : { ...held, loadingMore: false },
        );
      } catch {
        if (signal.aborted) return;
        this.#set((held) => ({ ...held, loadingMore: false, failed: true }));
      }
    });
  }

  readonly getSnapshot = (): AgentHistoryRead => this.#read;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Reads the newest page now. Returns what stops reading: what flies is dropped. */
  open(): () => void {
    this.#reads.want("newest");
    return () => {
      this.#reads.close();
      this.#set((held) => (held.loadingMore ? { ...held, loadingMore: false } : held));
    };
  }

  /**
   * The agent's live revision now. The first one told is where reading began. A revision that
   * went away (the socket reattached) and came back unchanged reads nothing; any other reads the
   * newest page again.
   */
  moved(revision: string | null | undefined): void {
    if (this.#revision === undefined) {
      this.#revision = revision ?? null;
      return;
    }
    if (revision == null || revision === this.#revision) return;
    this.#revision = revision;
    this.#reads.want("newest");
  }

  /** Reads the page before the earliest held, when the Home holds more. */
  showEarlier(): void {
    const { page, loadingMore } = this.#read;
    if (!page?.nextBefore || loadingMore) return;
    this.#set((held) => ({ ...held, loadingMore: true, failed: false }));
    this.#reads.want("earlier");
  }

  /** Reads the newest page again after a failure; a first read that failed says it is loading. */
  retry(): void {
    this.#set((held) => ({ ...held, page: held.page ?? undefined, failed: false }));
    this.#reads.want("newest");
  }

  #set(next: (held: AgentHistoryRead) => AgentHistoryRead): void {
    const read = next(this.#read);
    if (read === this.#read) return;
    this.#read = read;
    for (const listener of this.#listeners) listener();
  }
}
