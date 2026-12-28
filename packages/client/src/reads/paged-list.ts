import { createClientRead, type ClientRead } from "../reads/client-read.js";
import { clientScopeKey, type ClientSession } from "../connections/connection-controller.js";
import type { ClientIssue } from "../feedback/client-issue.js";

export interface KeysetPage<Item> {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
}
export interface PagedListState<Item, First> {
  readonly first: First | null;
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly error: ClientIssue | null;
  readonly capped: boolean;
}
export const pagedListBound = 1000;
interface Pages<Item, First> {
  readonly scope: string | null;
  readonly first: First;
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
  readonly pages: number;
}

export class PagedList<Item, First extends KeysetPage<Item> = KeysetPage<Item>> {
  readonly #resource: ClientRead<Pages<Item, First>>;
  #append: "pending" | "active" | null = null;
  #reset = false;
  #source: ReturnType<ClientRead<Pages<Item, First>>["getSnapshot"]> | null = null;
  #state: PagedListState<Item, First> = {
    first: null,
    items: [],
    nextCursor: null,
    loading: false,
    loadingMore: false,
    error: null,
    capped: false,
  };
  constructor(
    session: ClientSession,
    read: (cursor: string | null) => Promise<First>,
    bound = pagedListBound,
    subscribeInvalidation?: (listener: () => void) => () => void,
  ) {
    this.#resource = createClientRead(session, {
      key: "pages",
      label: "this list",
      remember: true,
      ...(subscribeInvalidation === undefined ? {} : { subscribeInvalidation }),
      read: async (signal) => {
        const append = this.#append === "pending";
        const reset = !append && this.#reset;
        if (append) this.#append = "active";
        this.#reset = false;
        try {
          const scope = clientScopeKey(session.connection.getSnapshot().scope);
          const current = this.#resource.getSnapshot();
          const sameScope = current.status === "ready" && current.data.scope === scope;
          if (append && sameScope) {
            if (current.data.nextCursor === null) return current.data;
            const page = await read(current.data.nextCursor);
            signal.throwIfAborted();
            return {
              scope,
              first: current.data.first,
              items: [...current.data.items, ...page.items].slice(0, bound),
              nextCursor: page.nextCursor,
              pages: current.data.pages + 1,
            };
          }
          const targetPages = !reset && sameScope ? current.data.pages : 1;
          const first = await read(null);
          signal.throwIfAborted();
          const items: Item[] = first.items.slice(0, bound);
          let nextCursor = first.nextCursor;
          let pages = 1;
          while (pages < targetPages && nextCursor && items.length < bound) {
            const page = await read(nextCursor);
            signal.throwIfAborted();
            for (const item of page.items) {
              if (items.length >= bound) break;
              items.push(item);
            }
            nextCursor = page.nextCursor;
            pages += 1;
          }
          return { scope, first, items, nextCursor, pages };
        } finally {
          if (append && this.#append === "active") this.#append = null;
        }
      },
    });
    this.#bound = bound;
  }
  readonly #bound: number;
  getState = (): PagedListState<Item, First> => {
    const source = this.#resource.getSnapshot();
    if (this.#source === source) return this.#state;
    this.#source = source;
    const data = source.status === "ready" ? source.data : null;
    const capped = !!data?.nextCursor && data.items.length >= this.#bound;
    this.#state = {
      first: data?.first ?? null,
      items: data?.items ?? [],
      nextCursor: capped ? null : (data?.nextCursor ?? null),
      loading: source.status === "loading" || source.status === "waiting",
      loadingMore: source.status === "ready" && source.refreshing && this.#append !== null,
      error: source.issue,
      capped,
    };
    return this.#state;
  };
  subscribe = (listener: () => void): (() => void) => this.#resource.subscribe(listener);
  reload = (): Promise<void> => {
    this.#append = null;
    this.#reset = true;
    return this.#resource.refresh().finally(() => {
      this.#reset = false;
    });
  };
  more = (): Promise<void> => {
    const state = this.getState();
    if (!state.nextCursor || this.#append !== null) return Promise.resolve();
    this.#append = "pending";
    this.#reset = false;
    return this.#resource.refresh().finally(() => {
      if (this.#append === "pending") this.#append = null;
    });
  };
  dispose = (): void => this.#resource.dispose();
}
