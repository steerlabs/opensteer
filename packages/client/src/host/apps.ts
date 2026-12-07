import { homeFailureText } from "./failure-text.js";
import type {
  PluginEngineStateView,
  PluginLocalToolSummaryView,
  PluginSummaryView,
  PluginsInstalledFilter,
} from "@opensteer/protocol";
import type { HostClient } from "./client.js";
import { unwrapRpcResult } from "./host-session-client.js";
import { clientIssue, type ClientIssue } from "../feedback/client-issue.js";
import { pagedListBound } from "../reads/paged-list.js";

export type AppAction = "rename" | "start" | "stop" | "delete" | "open";
/**
 * An action on a plugin the list no longer shows, such as a Delete the Host
 * withdrew from the list before it could say how it ended. `message` is null
 * while it is still pending.
 */
export interface AppActionNotice {
  readonly pluginId: string;
  /** The plugin's name when the action began. */
  readonly name: string;
  readonly action: AppAction;
  readonly message: string | null;
}
/** An action on a plugin that failed, in words `homeFailureText` made safe to show. */
export interface AppActionFailure {
  readonly action: AppAction;
  readonly message: string;
}
export interface PluginsListState {
  /** Null until the first read lands, or while the plugin engine is starting. */
  readonly plugins: readonly PluginSummaryView[] | null;
  /** Engine state from the last read; null until the first read lands. */
  readonly engine: PluginEngineStateView | null;
  /** Cursor for `plugins.installed.page`; null on the last page or before the first read. */
  readonly cursor: string | null;
  /** Device-data tools reported alongside installed plugins. */
  readonly local: readonly PluginLocalToolSummaryView[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly loadingMore: boolean;
  readonly moreError: ClientIssue | null;
  readonly pending: ReadonlyMap<string, AppAction>;
  readonly failures: ReadonlyMap<string, AppActionFailure>;
  /** Pending and failed actions whose plugin is not in `plugins`, shown apart from any row. */
  readonly notices: readonly AppActionNotice[];
}
export interface PluginsSource {
  readonly client: Pick<HostClient, "rpc">;
  readonly filter?: PluginsInstalledFilter;
  /** HostSnapshot.pluginsRevision: bumped by `host.plugins-changed` and by every reconnect. */
  readonly revision: () => number;
  readonly subscribe: (listener: () => void) => () => void;
}

/** Strips empty/whitespace search text so `plugins.installed.list` always receives a valid filter. */
export function normalizePluginsFilter(filter?: PluginsInstalledFilter): PluginsInstalledFilter {
  const query = filter?.query?.trim();
  return {
    ...(filter?.hasPage !== undefined ? { hasPage: filter.hasPage } : {}),
    ...(query ? { query } : {}),
  };
}

const initial: PluginsListState = {
  plugins: null,
  engine: null,
  cursor: null,
  local: [],
  loading: false,
  error: null,
  loadingMore: false,
  moreError: null,
  pending: new Map(),
  failures: new Map(),
  notices: [],
};

const pendingWords: Record<AppAction, string> = {
  rename: "Renaming",
  start: "Starting",
  stop: "Stopping",
  delete: "Deleting",
  open: "Opening",
};
const failedWords: Record<AppAction, string> = {
  rename: "renamed",
  start: "started",
  stop: "stopped",
  delete: "deleted",
  open: "opened",
};
/** One line naming a notice's plugin and action, the same on every surface. */
export function appNoticeTitle(notice: AppActionNotice): string {
  return notice.message === null
    ? `${pendingWords[notice.action]} “${notice.name}”…`
    : `“${notice.name}” could not be ${failedWords[notice.action]}`;
}

function message(error: unknown): string {
  return homeFailureText(error, "Something went wrong.");
}

/**
 * The person's installed plugins (all, or filtered by `hasPage` / `query`), read
 * only while a page shows them. One read is in flight at a time: a change while
 * it is out queues at most one more, and an answer read before a change is never
 * applied.
 */
export class PluginsList {
  readonly #source: PluginsSource;
  readonly #filter: PluginsInstalledFilter;
  #state = initial;
  readonly #listeners = new Set<() => void>();
  #release: (() => void) | null = null;
  #loadedRevision: number | null = null;
  /** The revision the newest read asked for, so a notification without a change asks nothing. */
  #askedRevision: number | null = null;
  #inFlight: { readonly revision: number; readonly done: Promise<void> } | null = null;
  #successor: Promise<void> | null = null;
  #pageRequest: object | null = null;
  readonly #readCursors = new Set<string>();
  /** Each pending or failed action's plugin name, as it was when the action began. */
  readonly #names = new Map<string, string>();

  constructor(source: PluginsSource) {
    this.#source = source;
    this.#filter = normalizePluginsFilter(source.filter);
  }
  get state(): PluginsListState {
    return this.#state;
  }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    if (!this.#release) {
      this.#release = this.#source.subscribe(() => {
        if (this.#source.revision() !== this.#askedRevision) void this.#read();
      });
      if (this.#source.revision() !== this.#loadedRevision || this.#state.error) void this.#read();
    }
    return () => {
      this.#listeners.delete(listener);
      if (!this.#listeners.size) {
        this.#release?.();
        this.#release = null;
        // An unwatched list may go stale; the next page view rereads it.
        this.#loadedRevision = null;
        this.#askedRevision = null;
      }
    };
  }
  reload(): Promise<void> {
    return this.#read();
  }
  async more(): Promise<void> {
    const { cursor, plugins } = this.#state;
    const revision = this.#source.revision();
    if (!cursor || !plugins || this.#pageRequest || revision !== this.#loadedRevision) return;
    const request = {};
    this.#pageRequest = request;
    const current = () => this.#pageRequest === request && this.#source.revision() === revision;
    this.#set({ loadingMore: true, moreError: null });
    try {
      const page = unwrapRpcResult(
        await this.#source.client.rpc["plugins.installed.page"]({ ...this.#filter, cursor }),
      );
      if (!current()) return;
      this.#readCursors.add(cursor);
      const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
      for (const plugin of page.plugins) byId.set(plugin.id, plugin);
      const next = page.cursor;
      this.#set({
        plugins: [...byId.values()].slice(0, pagedListBound),
        cursor: next && !this.#readCursors.has(next) && byId.size < pagedListBound ? next : null,
        loadingMore: false,
      });
    } catch (error) {
      if (!current()) return;
      this.#set({
        loadingMore: false,
        moreError: clientIssue(error, {
          operation: "read",
          label: this.#filter.hasPage ? "more apps" : "more plugins",
        }),
      });
    } finally {
      if (this.#pageRequest === request) this.#pageRequest = null;
    }
  }
  /** Runs one per-plugin action (such as opening its tab) with shared pending and failure display. */
  async track(pluginId: string, action: AppAction, run: () => Promise<unknown>): Promise<boolean> {
    if (this.#state.pending.has(pluginId)) return false;
    this.#names.set(
      pluginId,
      this.#state.plugins?.find((plugin) => plugin.id === pluginId)?.name ??
        this.#names.get(pluginId) ??
        "This plugin",
    );
    const pending = new Map(this.#state.pending).set(pluginId, action);
    const failures = new Map(this.#state.failures);
    failures.delete(pluginId);
    this.#set({ pending, failures });
    try {
      await run();
      return true;
    } catch (error) {
      this.#set({
        failures: new Map(this.#state.failures).set(pluginId, { action, message: message(error) }),
      });
      return false;
    } finally {
      const after = new Map(this.#state.pending);
      after.delete(pluginId);
      this.#set({ pending: after });
    }
  }
  dismissFailure(pluginId: string): void {
    if (!this.#state.failures.has(pluginId)) return;
    const failures = new Map(this.#state.failures);
    failures.delete(pluginId);
    this.#set({ failures });
  }

  #read(): Promise<void> {
    const revision = this.#source.revision();
    this.#askedRevision = revision;
    const current = this.#inFlight;
    if (current) {
      if (current.revision === revision) return current.done;
      // At most one read waits behind the one out; it asks for whatever is newest then.
      return (this.#successor ??= current.done.then(() => {
        this.#successor = null;
        return this.#read();
      }));
    }
    const done = this.#fetch(revision).finally(() => {
      this.#inFlight = null;
    });
    this.#inFlight = { revision, done };
    return done;
  }
  async #fetch(revision: number): Promise<void> {
    this.#pageRequest = null;
    this.#readCursors.clear();
    this.#set({ loading: true, cursor: null, loadingMore: false, moreError: null });
    try {
      const view = unwrapRpcResult(
        await this.#source.client.rpc["plugins.installed.list"](this.#filter),
      );
      if (revision !== this.#source.revision()) return;
      this.#loadedRevision = revision;
      this.#set({
        plugins: view.plugins,
        engine: view.engine,
        cursor: view.cursor,
        local: view.local,
        loading: false,
        error: null,
      });
    } catch (error) {
      if (revision !== this.#source.revision()) return;
      this.#set({ loading: false, error: message(error) });
    }
  }
  #set(patch: Partial<PluginsListState>): void {
    let next: PluginsListState = { ...this.#state, ...patch };
    if (patch.plugins !== undefined || patch.pending || patch.failures) {
      for (const pluginId of this.#names.keys())
        if (!next.pending.has(pluginId) && !next.failures.has(pluginId))
          this.#names.delete(pluginId);
      const notices = this.#notices(next);
      if (notices.length || next.notices.length) next = { ...next, notices };
    }
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }
  #notices(state: PluginsListState): AppActionNotice[] {
    if (state.plugins === null) return [];
    const listed = new Set(state.plugins.map((plugin) => plugin.id));
    const notices: AppActionNotice[] = [];
    for (const [pluginId, name] of this.#names) {
      if (listed.has(pluginId)) continue;
      const failure = state.failures.get(pluginId);
      const action = failure?.action ?? state.pending.get(pluginId);
      if (action) notices.push({ pluginId, name, action, message: failure?.message ?? null });
    }
    return notices;
  }
}
