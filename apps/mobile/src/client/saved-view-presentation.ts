import { whenQuiet } from "../platform/scroll-activity.js";
import type { UserId } from "@opensteer/core";
import type { SavedViewCache } from "./saved-view-cache.js";
import {
  projectSavedTasks,
  savedViewScopeKey,
  sameTaskListSource,
  type HostSnapshot,
  type HostClient,
  type SavedHostView,
  type SavedTask,
  type SavedViewScope,
} from "@opensteer/client/host";

export type SavedSurface<T> =
  | { readonly source: "pending" | "blocked" | "live" }
  | {
      readonly source: "saved";
      readonly content: T;
      readonly capturedAt: string;
      /** Whose view it is: the person a draft written over it belongs to. */
      readonly userId: UserId;
    };
export interface SavedPresentationState {
  readonly tasks: SavedSurface<readonly SavedTask[]>;
  readonly failure: string | null;
}
const pending = { source: "pending" } as const;
const live = { source: "live" } as const;
const blocked = { source: "blocked" } as const;

/** Display-only owner. It never installs saved data in a Host model or initiates a Host read. */
export class SavedViewPresentation {
  readonly #cache: SavedViewCache;
  readonly #detachCache: () => void;
  readonly #now: () => Date;
  readonly #listeners = new Set<() => void>();
  #taskSource: HostSnapshot | null = null;
  #state: SavedPresentationState = { tasks: pending, failure: null };
  #id: string | null = null;
  #scope: SavedViewScope | null = null;
  #lease: () => boolean = () => false;
  #generation = 0;
  #captureRevision = 0;
  #client: HostClient | null = null;
  #detach: (() => void) | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #cancelQuiet: (() => void) | null = null;
  #fresh = { tasks: false };
  #diskAllowed = true;
  #disposed = false;
  #blocked = false;
  #userId: string | null = null;
  #savedUserId: string | null = null;
  #tasks: SavedTask[] | undefined;

  constructor(options: { readonly cache: SavedViewCache; readonly now?: () => Date }) {
    this.#cache = options.cache;
    this.#now = options.now ?? (() => new Date());
    this.#detachCache = this.#cache.subscribe(() => {
      if (this.#disposed) return;
      if (this.#id !== null && this.#cache.isBlocked(this.#id)) this.#diskAllowed = false;
      this.#publish({ ...this.#state, failure: this.#cache.getFailure() });
      if (!this.#invalidating()) this.#onLive();
    });
  }
  getSnapshot = (): SavedPresentationState => this.#state;
  getDeploymentId = (): string | null => this.#id;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  select(id: string | null, scope: SavedViewScope | null, isCurrent: () => boolean): void {
    if (this.#disposed) return;
    const same =
      id === this.#id &&
      (scope === null ||
        this.#scope === null ||
        savedViewScopeKey(scope) === savedViewScopeKey(this.#scope));
    this.#generation += 1;
    this.#cancelTimer();
    this.#detach?.();
    this.#detach = null;
    this.#client = null;
    this.#taskSource = null;
    this.#tasks = undefined;
    this.#userId = null;
    if (!same) {
      this.#fresh = { tasks: false };
      this.#diskAllowed = true;
      this.#blocked = false;
      this.#tasks = undefined;
      this.#userId = null;
      this.#savedUserId = null;
      this.#publish({ tasks: pending, failure: null });
    }
    this.#id = id;
    this.#scope = scope;
    this.#lease = isCurrent;
    if (id !== null && this.#cache.isBlocked(id)) {
      this.#diskAllowed = false;
      this.#publish({ tasks: blocked, failure: this.#cache.getFailure() });
      return;
    }
    if (scope !== null) void this.load(scope);
  }

  /** A late local credential read cannot restart or replace the selected live owner. */
  load(scope: SavedViewScope): Promise<void> {
    if (
      this.#disposed ||
      this.#id !== scope.hostIdentity.deploymentId ||
      this.#blocked ||
      this.#invalidating() ||
      !this.#lease()
    )
      return Promise.resolve();
    this.authorize(scope);
    if (
      this.#scope === null ||
      savedViewScopeKey(this.#scope) !== savedViewScopeKey(scope) ||
      !this.#diskAllowed ||
      this.#fresh.tasks
    )
      return Promise.resolve();
    const generation = this.#generation;
    const current = () => this.#current(generation);
    return this.#cache
      .load(scope, current)
      .then((view) => {
        if (!view || !current() || this.#fresh.tasks || this.#blocked) return;
        const user = this.#client?.getSnapshot().user?.id;
        if (user && user !== view.userId) {
          this.invalidate();
          return;
        }
        this.#savedUserId = view.userId;
        this.#publish({
          tasks: view.tasks
            ? {
                source: "saved",
                content: view.tasks,
                capturedAt: view.capturedAt,
                userId: view.userId,
              }
            : pending,
          failure: null,
        });
      })
      .catch(() => undefined);
  }

  /** A legacy login may acquire its ID after bootstrap, without starting a disk fallback. */
  authorize(scope: SavedViewScope, isCurrent?: () => boolean): void {
    if (this.#id !== scope.hostIdentity.deploymentId || this.#disposed) return;
    if (this.#scope && savedViewScopeKey(this.#scope) !== savedViewScopeKey(scope)) return;
    if (isCurrent) this.#lease = isCurrent;
    const initializing = this.#scope === null;
    this.#scope = scope;
    this.#onLive();
    if (initializing && !this.#blocked && !this.#invalidating() && this.#tasks) {
      this.#scheduleWrite();
    }
  }
  attach(client: HostClient): void {
    if (this.#disposed) return;
    this.#detach?.();
    this.#client = client;
    this.#blocked = false;
    this.#detach = client.subscribe(() => this.#onLive());
    this.#onLive();
  }
  /** Auth-changing UI/sign-out calls this synchronously, before key deletion awaits. */
  block(): void {
    this.#generation += 1;
    this.#blocked = true;
    this.#scope = null;
    this.#diskAllowed = false;
    this.#cancelTimer();
    this.#detach?.();
    this.#detach = null;
    this.#client = null;
    this.#tasks = undefined;
    this.#savedUserId = null;
    this.#userId = null;
    this.#publish({ tasks: blocked, failure: this.#state.failure });
  }
  retryInvalidation(): Promise<void> {
    return this.#cache.retryInvalidation();
  }

  /** Revoke saved data for a Deployment while allowing a fresh authenticated capture. */
  invalidate(id: string | null = this.#id): void {
    if (id === null) return;
    if (id === this.#id) {
      this.#generation += 1;
      this.#diskAllowed = false;
      this.#taskSource = null;
      this.#cancelTimer();
      this.#tasks = undefined;
      this.#savedUserId = null;
      this.#userId = null;
      this.#publish({ tasks: blocked, failure: null });
    }
    void this.#cache.invalidate(id);
  }

  detach(): void {
    // Disposing before any HostClient has attached must not cancel an in-flight
    // cold-launch disk read for the currently selected deployment. Cancellation
    // across sign-out, deselection, account changes, and invalidation is owned
    // by `select()`, `block()`, `invalidate()`, and the selection lease.
    if (this.#client === null && this.#detach === null) return;
    this.#generation += 1;
    this.#cancelTimer();
    this.#detach?.();
    this.#detach = null;
    this.#client = null;
    this.#tasks = undefined;
    this.#userId = null;
    this.#taskSource = null;
  }
  flush = async (): Promise<void> => {
    this.#cancelTimer();
    const scope = this.#scope,
      client = this.#client,
      generation = this.#generation,
      revision = this.#captureRevision;
    if (
      !scope ||
      !client ||
      !this.#userId ||
      this.#blocked ||
      this.#invalidating() ||
      // A write replaces the whole saved view, so it waits until this
      // attachment has captured the task list from a fresh answer.
      this.#tasks === undefined
    )
      return;
    const snapshot = client.getSnapshot();
    if (snapshot.user?.id !== this.#userId || snapshot.session !== "authenticated") return;
    const view: SavedHostView = {
      ...scope,
      userId: snapshot.user.id,
      capturedAt: this.#now().toISOString(),
      ...(this.#tasks ? { tasks: this.#tasks } : {}),
    };
    const current = () =>
      this.#current(generation) &&
      revision === this.#captureRevision &&
      !this.#blocked &&
      !this.#invalidating() &&
      this.#client === client &&
      client.getSnapshot().user?.id === view.userId &&
      client.getSnapshot().session === "authenticated";
    await this.#cache.write(view, current).catch(() => undefined);
  };
  dispose(): void {
    if (this.#disposed) return;
    this.block();
    this.#disposed = true;
    this.#detachCache();
    this.#listeners.clear();
  }

  #invalidating(): boolean {
    return this.#id !== null && this.#cache.isPending(this.#id);
  }
  #current(generation: number): boolean {
    return !this.#disposed && generation === this.#generation && this.#lease();
  }
  #onLive(): void {
    const client = this.#client;
    if (!client || this.#blocked || this.#disposed || !this.#lease()) return;
    // The controller can publish a refusal before the Host snapshot is cleared.
    if (client.connection.getSnapshot().issue?.code === "access-lost") return;
    const snapshot = client.getSnapshot();
    if (snapshot.session === "authentication-required") {
      this.invalidate();
      this.#detach?.();
      this.#detach = null;
      this.#client = null;
      return;
    }
    const ready = snapshot.savedViewReadiness;
    if (!ready || snapshot.session !== "authenticated" || !snapshot.user) return;
    if (this.#id !== null && !this.#invalidating()) this.#cache.confirm(this.#id);
    if (
      (this.#savedUserId && this.#savedUserId !== snapshot.user.id) ||
      (this.#userId && this.#userId !== snapshot.user.id)
    )
      this.invalidate();
    this.#userId = snapshot.user.id;
    let tasks = this.#state.tasks,
      dirty = false;
    if (ready.tasksReady) {
      this.#fresh.tasks = true;
      this.#diskAllowed = false;
      tasks = live;
      if (this.#taskSource === null || !sameTaskListSource(this.#taskSource, snapshot)) {
        this.#taskSource = snapshot;
        try {
          const next = projectSavedTasks(snapshot);
          if (JSON.stringify(next) !== JSON.stringify(this.#tasks)) {
            this.#tasks = next;
            dirty = true;
          }
        } catch {
          this.#tasks = undefined;
        }
      }
    }
    if (tasks !== this.#state.tasks) this.#publish({ ...this.#state, tasks });
    if (dirty) this.#captureRevision += 1;
    if (dirty && this.#scope !== null && !this.#invalidating()) {
      this.#scheduleWrite();
    }
  }
  #scheduleWrite(): void {
    // Leave an existing quiet request in place so a continuing stream of
    // updates cannot move its deadline. The callback reads the latest view.
    if (this.#cancelQuiet !== null) return;
    this.#cancelTimer();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      let ran = false;
      const cancel = whenQuiet(() => {
        ran = true;
        this.#cancelQuiet = null;
        void this.flush();
      });
      if (!ran) this.#cancelQuiet = cancel;
    }, 2_000);
  }

  #cancelTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#cancelQuiet?.();
    this.#cancelQuiet = null;
  }
  #publish(state: SavedPresentationState): void {
    this.#state = state;
    for (const listener of this.#listeners) {
      // Optional presentation must never fail an authoritative Host installation.
      try {
        listener();
      } catch {
        /* The next snapshot can notify this observer again. */
      }
    }
  }
}
