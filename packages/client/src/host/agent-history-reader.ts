import type { AgentCommandActivity, AgentOperationView } from "@opensteer/core";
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

/** An operation the Home may still change: it has no outcome yet (running, or asking). */
const openOperation = (operation: AgentOperationView) => operation.outcome === null;

/** A command the Home may still change: running, asking, or approved and not yet done. */
const openCommand = (command: AgentCommandActivity) =>
  command.status === "running" ||
  command.status === "asked" ||
  (command.status === "approved" && (command.outcome === null || command.outcome === "running"));

/**
 * How far below the newest page what is held may have changed since it was read: the time of
 * the oldest open item the newest page no longer holds (laying it over them left their old
 * copies), or null when there is none.
 */
export function oldestOpenBelow(held: AgentActivityPage, newest: AgentActivityPage): string | null {
  const fresh = new Set([...newest.operations, ...newest.commands].map(({ id }) => id));
  let oldest: string | null = null;
  for (const item of [
    ...held.operations.filter(openOperation),
    ...held.commands.filter(openCommand),
  ])
    if (!fresh.has(item.id) && (oldest === null || Date.parse(item.createdAt) < Date.parse(oldest)))
      oldest = item.createdAt;
  return oldest;
}

/** At most this many pages are reread to settle what is held, however much was read before. */
const settlePages = 20;

/**
 * One connected agent's history, read by one reader. It reads the newest page when opened, again
 * whenever the agent's live `epoch:activity` moves (`moved`), and an earlier page when the person
 * asks (`showEarlier`). One read flies at a time: a move while one flies reads once more when it
 * lands, so an agent that keeps working never starves its view, and each result is laid over
 * what is held when it lands, never over what was held when it began. When the newest page no
 * longer reaches an item held open (an ask the agent left waiting while it made more than a page
 * of other calls), the pages below it are read again down to that item (`settle`), so an answer
 * or an end shows there too.
 */
export class AgentHistoryReader {
  #read: AgentHistoryRead = { page: undefined, loadingMore: false, failed: false };
  readonly #listeners = new Set<() => void>();
  readonly #reads: SerialReads<"newest" | "earlier" | "settle">;
  /** The live revision last seen; undefined until the first is told. */
  #revision: string | null | undefined;
  /** The live revision went away (`moved`), and the history was read again for it. */
  #away = false;
  /**
   * Where settling stands: the cursor of the next page to reread below the newest, the time of
   * the oldest open item it rereads down to, and how many pages it has reread.
   */
  #settle: { readonly from: string; readonly to: string; readonly pages: number } | null = null;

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
          // Laid over what was held: what it holds open below the newest page is read again.
          const laid = this.#read.page;
          const to = laid && laid !== newest ? oldestOpenBelow(laid, newest) : null;
          if (to && newest.nextBefore) {
            // Settling already under way keeps its place; it only reaches deeper if it must.
            const under = this.#settle;
            this.#settle = under
              ? { ...under, to: Date.parse(to) < Date.parse(under.to) ? to : under.to }
              : { from: newest.nextBefore, to, pages: 0 };
            this.#reads.want("settle");
          }
        } catch {
          if (signal.aborted) return;
          // What is held stays; the agent's next move reads again.
          this.#set((held) => (held.page ? held : { ...held, page: null, failed: true }));
        }
        return;
      }
      if (kind === "settle") return this.#settleBelow(read, signal);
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
      this.#settle = null;
      this.#set((held) => (held.loadingMore ? { ...held, loadingMore: false } : held));
    };
  }

  /**
   * The agent's live revision now. The first one told is where reading began. One that goes away
   * (the socket reattached) reads the newest page once, and comes back unchanged reading nothing
   * more; any other reads the newest page again.
   */
  moved(revision: string | null | undefined): void {
    if (this.#revision === undefined) {
      this.#revision = revision ?? null;
      return;
    }
    if (revision == null) {
      // The socket reattached, and the Home tells again only the work still open: work that
      // closed meanwhile is told by nothing, so the history is read once now. The revision it
      // had is kept, so the same one told back reads nothing more.
      if (this.#revision !== null && !this.#away) {
        this.#away = true;
        this.#reads.want("newest");
      }
      return;
    }
    this.#away = false;
    if (revision === this.#revision) return;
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

  /**
   * Rereads one page below the newest, from where settling stands, and lays it over what is held
   * with its fresh copies first. While the item it settles toward (`oldestOpenBelow`) lies deeper,
   * it wants the next page, behind any newest read already wanted, so a busy agent's newest steps
   * still land between pages. It stops at the page that reaches that item, at the end of the
   * history, or after `settlePages`; a failed page leaves what is held, and the agent's next move
   * tries again.
   */
  async #settleBelow(
    read: (before: string | null, signal: AbortSignal) => Promise<AgentActivityPage>,
    signal: AbortSignal,
  ): Promise<void> {
    const wanted = this.#settle;
    this.#settle = null;
    if (!wanted || !this.#read.page) return;
    let fresh: AgentActivityPage;
    try {
      fresh = await read(wanted.from, signal);
    } catch {
      return;
    }
    if (signal.aborted) return;
    this.#set((held) =>
      held.page ? { ...held, page: joinPages(fresh, held.page, held.page.nextBefore) } : held,
    );
    const oldestRead = fresh.operations.at(-1)?.createdAt;
    const deeper = oldestRead !== undefined && Date.parse(oldestRead) > Date.parse(wanted.to);
    if (!deeper || !fresh.nextBefore || wanted.pages + 1 >= settlePages) return;
    this.#settle = { from: fresh.nextBefore, to: wanted.to, pages: wanted.pages + 1 };
    this.#reads.want("settle");
  }

  #set(next: (held: AgentHistoryRead) => AgentHistoryRead): void {
    const read = next(this.#read);
    if (read === this.#read) return;
    this.#read = read;
    for (const listener of this.#listeners) listener();
  }
}
