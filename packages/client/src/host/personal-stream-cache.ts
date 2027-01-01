import type {
  PersonalResumeCursor,
  PersonalShellSnapshotSchema,
} from "@opensteer/protocol/personal-sync";
import type { SavedDeviceTabs } from "./device-tabs.js";
import type { TranscriptState } from "./thread-transcript-store.js";

/**
 * Raised whenever what a saved scope holds may be wrong for the current Host. 71: a shell saved
 * before the Host sent only sidebar tasks may hold the task that was selected as it loaded, a
 * nested helper among them, and a resume replays only what changed after it. 72 puts the fence
 * in the mobile file header for bounded startup reads. 73 reloads shells that could have dropped
 * group IDs or whole task rows while keeping the cursor past their last change. 74: likewise, a
 * version that did not know the shell's `main-computer` row dropped it and kept an ended pause. 75: a
 * task's work counts the tasks that ask under another name. 76: a version that did not know chats
 * saved them as ordinary tasks.
 */
export const personalCacheFormat = 76;

export interface PersonalCacheScope {
  readonly deploymentId: string;
  readonly viewerId: string;
  readonly epoch: string;
  readonly scopeKey: PersonalResumeCursor["scopeKey"] | "tabs";
  readonly format: typeof personalCacheFormat;
}

export type PersonalStreamCheckpoint = {
  readonly scope: PersonalCacheScope;
} & (
  | {
      readonly kind: "shell";
      readonly cursor: PersonalResumeCursor;
      /** Keeps its `session`: a cold start resumes the socket with it before any read. */
      readonly state: import("zod").infer<typeof PersonalShellSnapshotSchema>;
    }
  | {
      readonly kind: "detail";
      readonly cursor: PersonalResumeCursor;
      /** Read with its long work folded. Absent, some of its steps may be missing without a mark. */
      readonly folded?: true;
      readonly state: NonNullable<TranscriptState["snapshot"]>;
    }
  /**
   * Nothing resumes from it, and it outlives its epoch: the tabs are the person's, whatever became
   * of the Host's history. Its scope says which epoch the Host's part of it is of.
   */
  | { readonly kind: "tabs"; readonly cursor?: never; readonly state: SavedDeviceTabs }
);
export type PersonalShellCheckpoint = Extract<PersonalStreamCheckpoint, { kind: "shell" }>;

type Identity = Pick<PersonalCacheScope, "deploymentId" | "viewerId" | "epoch">;

type Viewer = Pick<PersonalCacheScope, "deploymentId" | "viewerId">;

export type CheckpointQuietGate = (
  callback: () => void,
  options: { readonly maxDelayMs: number },
) => (() => void) | void;

export interface PreparedPersonalCheckpoint {
  readonly checkpoint: PersonalStreamCheckpoint;
  readonly fence: number;
  readonly value: string;
  readonly bytes: Uint8Array;
}

export function preparePersonalCheckpoint(
  checkpoint: PersonalStreamCheckpoint,
  fence: number,
): PreparedPersonalCheckpoint | null {
  const value = JSON.stringify({ ...checkpoint, fence });
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength > personalCheckpointMaxBytes) return null;
  return { checkpoint, fence, value, bytes };
}

export interface PersonalStreamCache {
  readonly whenQuiet?: CheckpointQuietGate;
  /**
   * The fence a writer for this viewer takes once its identity is confirmed. A clear of the viewer,
   * its Deployment or everything raises the fence, so every write taken under an older one, from
   * any process sharing the storage, is refused and every record saved under one is never loaded.
   */
  fence(viewer: Viewer): Promise<number>;
  /**
   * The newest saved shell, for this Deployment when named, with the fence it was saved under: any
   * clear since has raised it.
   */
  latestShell(
    deploymentId?: string,
    /** Start other reads alongside the shell. The index alone never authorizes display. */
    onReading?: (identity: Pick<PersonalCacheScope, "deploymentId" | "viewerId" | "epoch">) => void,
  ): Promise<(PersonalShellCheckpoint & { readonly fence: number }) | null>;
  /** Null when nothing is saved. A record that could not be read rejects. */
  load(scope: PersonalCacheScope): Promise<PersonalStreamCheckpoint | null>;
  /**
   * Whether it was saved. `session` is the Host session the writer saved under; storage refuses it
   * once that ended.
   */
  commit(
    checkpoint: PersonalStreamCheckpoint,
    isCurrent: () => boolean,
    fence: number,
    session?: string,
    prepared?: PreparedPersonalCheckpoint,
  ): Promise<boolean>;
  remove(scope: PersonalCacheScope): Promise<void>;
  removeThread(identity: Identity, threadId: string): Promise<void>;
  removeViewer(identity: Viewer): Promise<void>;
  /** What was saved of the Host's history for a viewer. Their tabs outlive it, and stay as saved. */
  removeHistory(identity: Viewer): Promise<void>;
  removeDeployment(deploymentId: string): Promise<void>;
  clear(): Promise<void>;
}

/** Raised by each clear; a viewer's fence is the sum of the three that cover it. */
export interface CheckpointFences {
  readonly all: number;
  readonly deployments: Readonly<Record<string, number>>;
  /** Keyed by `checkpointViewerKey`. */
  readonly viewers: Readonly<Record<string, number>>;
}
export const noCheckpointFences: CheckpointFences = { all: 0, deployments: {}, viewers: {} };

export function checkpointViewerKey(viewer: Viewer) {
  return JSON.stringify([viewer.deploymentId, viewer.viewerId]);
}

export function checkpointFence(fences: CheckpointFences, viewer: Viewer) {
  return (
    fences.all +
    (fences.deployments[viewer.deploymentId] ?? 0) +
    (fences.viewers[checkpointViewerKey(viewer)] ?? 0)
  );
}

/** The fences once a clear of `scope` (a viewer, a Deployment, or everything when empty) lands. */
export function raiseCheckpointFence(
  fences: CheckpointFences,
  scope: Partial<Viewer>,
): CheckpointFences {
  if (scope.deploymentId !== undefined && scope.viewerId !== undefined) {
    const key = checkpointViewerKey({ deploymentId: scope.deploymentId, viewerId: scope.viewerId });
    return { ...fences, viewers: { ...fences.viewers, [key]: (fences.viewers[key] ?? 0) + 1 } };
  }
  if (scope.deploymentId !== undefined)
    return {
      ...fences,
      deployments: {
        ...fences.deployments,
        [scope.deploymentId]: (fences.deployments[scope.deploymentId] ?? 0) + 1,
      },
    };
  return { ...fences, all: fences.all + 1 };
}

/**
 * One value per key. A write replaces its key whole or not at all, so a failed or interrupted
 * write leaves the previous value readable; other keys are untouched. `write` and `clear` each
 * check or raise the fences in the same transaction as their keys, so another process sharing the
 * storage cannot land a write between a clear and its fence.
 */
export interface CheckpointStorage {
  /** With the shell hint, storage may omit non-shell entries. */
  list(
    hint?: "shell",
  ): Promise<readonly { readonly key: string; readonly savedAt: number; readonly bytes: number }[]>;
  read(key: string): Promise<string | null>;
  fences(): Promise<CheckpointFences>;
  /** Writes only while `checkpointFence(fences, guard)` is still `guard.fence`; says whether. */
  write(
    key: string,
    value: string,
    guard: Viewer & {
      readonly fence: number;
      readonly session?: string | undefined;
      readonly isCurrent?: () => boolean;
    },
    bytes?: Uint8Array,
  ): Promise<boolean>;
  remove(keys: readonly string[]): Promise<void>;
  /** Removes every key `matches` accepts, including files whose header scan is still pending. */
  removeMatching?(matches: (key: string) => boolean): Promise<void>;
  /** Removes every key `matches` accepts and raises the fence for `scope`, together. */
  clear(matches: (key: string) => boolean, scope: Partial<Viewer>): Promise<void>;
}

export const personalCheckpointMaxBytes = 1024 * 1024;
/**
 * How many task details, and how many bytes of them, stay saved across every Deployment. A
 * Deployment's newest shell and tabs are kept apart from this budget. A browser profile keeps few;
 * a phone that shows them with no connection asks for more.
 */
export interface PersonalDetailBudget {
  readonly entries: number;
  readonly bytes: number;
}
const defaultDetailBudget: PersonalDetailBudget = { entries: 16, bytes: 8 * 1024 * 1024 };

type Key = {
  readonly key: string;
  readonly format: unknown;
  readonly deploymentId: string;
  readonly viewerId: string;
  readonly epoch: string;
  readonly scopeKey: string;
  readonly threadId: string | null;
};

function storageKey(scope: PersonalCacheScope, threadId: string | null) {
  return JSON.stringify([
    scope.format,
    scope.deploymentId,
    scope.viewerId,
    scope.scopeKey === "tabs" ? "" : scope.epoch,
    scope.scopeKey,
    threadId,
  ]);
}

/**
 * The Deployment a stored key belongs to, so storage can hold each record to that Deployment's
 * current session without knowing the rest of the key.
 */
export function checkpointKeyDeployment(key: string): string | null {
  return checkpointKeyViewer(key)?.deploymentId ?? null;
}

export function checkpointKeyViewer(key: string): Viewer | null {
  return parseKey(key);
}

export function checkpointKeyIsDetail(key: string): boolean {
  const parsed = parseKey(key);
  return (
    parsed !== null &&
    parsed.threadId !== null &&
    parsed.scopeKey !== "shell" &&
    parsed.scopeKey !== "tabs"
  );
}

function parseKey(key: string): Key | null {
  try {
    const value: unknown = JSON.parse(key);
    if (!Array.isArray(value) || value.length !== 6) return null;
    const [format, deploymentId, viewerId, epoch, scopeKey, threadId] = value as unknown[];
    if (
      typeof deploymentId !== "string" ||
      typeof viewerId !== "string" ||
      typeof epoch !== "string" ||
      typeof scopeKey !== "string" ||
      (threadId !== null && typeof threadId !== "string")
    )
      return null;
    return { key, format, deploymentId, viewerId, epoch, scopeKey, threadId };
  } catch {
    return null;
  }
}

/** A detail key names its root thread so a revoked task removes its node scopes too. */
function threadOf(scopeKey: string, checkpoint?: PersonalStreamCheckpoint) {
  if (scopeKey.startsWith("thread:")) return scopeKey.slice("thread:".length);
  return checkpoint?.kind === "detail" ? checkpoint.state.thread.id : null;
}

type Stored = PersonalStreamCheckpoint & { readonly fence: number };

function parse(serialized: string | null): Stored | null {
  if (!serialized) return null;
  try {
    const value: unknown = JSON.parse(serialized);
    return value && typeof value === "object" && typeof Reflect.get(value, "fence") === "number"
      ? (value as Stored)
      : null;
  } catch {
    return null;
  }
}

/** Saved scope checkpoints, one storage key per scope. Callers validate what `load` returns. */
export function createPersonalStreamCache(
  storage: CheckpointStorage,
  options: {
    readonly whenQuiet?: CheckpointQuietGate;
    readonly detailBudget?: PersonalDetailBudget;
  } = {},
): PersonalStreamCache {
  const budget = options.detailBudget ?? defaultDetailBudget;
  let tail = Promise.resolve();
  let invalidations = noCheckpointFences;
  const revoking = new Map<string, Partial<Viewer>>();
  let removalGen = 0;
  let activeReads = 0;
  const activeRemovals = new Set<(key: Key) => boolean>();
  const completedRemovals: Array<{ readonly gen: number; readonly match: (key: Key) => boolean }> =
    [];
  const covers = (scope: Partial<Viewer>, viewer: Viewer) =>
    (scope.deploymentId === undefined || scope.deploymentId === viewer.deploymentId) &&
    (scope.viewerId === undefined || scope.viewerId === viewer.viewerId);
  const blocked = (viewer: Viewer, started: CheckpointFences) =>
    checkpointFence(started, viewer) !== checkpointFence(invalidations, viewer) ||
    [...revoking.values()].some((scope) => covers(scope, viewer));
  const removed = (entry: Key, startedRemovalGen: number) => {
    for (const match of activeRemovals) if (match(entry)) return true;
    for (const done of completedRemovals)
      if (done.gen > startedRemovalGen && done.match(entry)) return true;
    return false;
  };
  const withRead = async <T>(work: (startedRemovalGen: number) => Promise<T>): Promise<T> => {
    const startedRemovalGen = removalGen;
    activeReads += 1;
    try {
      return await work(startedRemovalGen);
    } finally {
      activeReads -= 1;
      if (activeReads === 0) completedRemovals.length = 0;
    }
  };
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const done = tail.then(work);
    tail = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  };
  const keys = async (mode?: "shell" | "prune") => {
    const listed = await storage.list(mode === "shell" ? "shell" : undefined);
    const parsed = listed.map((entry) => ({ ...entry, parsed: parseKey(entry.key) }));
    // Another format is never migrated: it is removed the first time it is seen.
    if (mode === "prune") {
      const stale = parsed.filter(({ parsed }) => parsed?.format !== personalCacheFormat);
      if (stale.length) await storage.remove(stale.map(({ key }) => key));
    }
    return parsed.flatMap(({ parsed, savedAt, bytes }) =>
      parsed && parsed.format === personalCacheFormat ? [{ ...parsed, savedAt, bytes }] : [],
    );
  };
  const removeWhere = (match: (key: Key) => boolean) => {
    const gen = ++removalGen;
    activeRemovals.add(match);
    return serial(async () => {
      try {
        if (storage.removeMatching) {
          await storage.removeMatching((rawKey) => {
            const parsed = parseKey(rawKey);
            return Boolean(parsed && parsed.format === personalCacheFormat && match(parsed));
          });
        } else {
          const doomed = (await keys("prune")).filter(match).map(({ key }) => key);
          if (doomed.length) await storage.remove(doomed);
        }
      } finally {
        activeRemovals.delete(match);
        if (activeReads > 0) completedRemovals.push({ gen, match });
      }
    });
  };
  const clearWhere = (match: (key: Key) => boolean, scope: Partial<Viewer>) => {
    // Read-side invalidation starts at the call, even if the durable purge sits behind a write.
    invalidations = raiseCheckpointFence(invalidations, scope);
    revoking.set(JSON.stringify([scope.deploymentId, scope.viewerId]), scope);
    const covered = [...revoking].filter(
      ([, pending]) =>
        (scope.deploymentId === undefined || scope.deploymentId === pending.deploymentId) &&
        (scope.viewerId === undefined || scope.viewerId === pending.viewerId),
    );
    return serial(async () => {
      await storage.clear((key) => {
        const parsed = parseKey(key);
        // Another format's key is never this viewer's to keep.
        return !parsed || parsed.format !== personalCacheFormat || match(parsed);
      }, scope);
      // A failed purge keeps its scope blocked until a successful purge covers it.
      for (const [id, pending] of covered) if (revoking.get(id) === pending) revoking.delete(id);
    });
  };
  /** A record saved before its viewer's last clear is never handed out. */
  const current = async (held: Stored | null) => {
    if (!held?.scope) return null;
    return held.fence === checkpointFence(await storage.fences(), held.scope) ? held : null;
  };
  const evict = async (writtenKey: string) => {
    // A filesystem clock may give successive writes the same millisecond.
    const held = (await keys("prune")).sort(
      (a, b) =>
        b.savedAt - a.savedAt || Number(b.key === writtenKey) - Number(a.key === writtenKey),
    );
    // Keep one task list, and one list of tabs, per Deployment, independent of the shared detail
    // budget.
    const lists = new Set<string>();
    let details = 0;
    let bytes = 0;
    const doomed = held.filter((entry) => {
      if (entry.threadId === null) {
        const list = `${entry.scopeKey}:${entry.deploymentId}`;
        if (lists.has(list)) return true;
        lists.add(list);
        return false;
      }
      details++;
      bytes += entry.bytes;
      return details > budget.entries || bytes > budget.bytes;
    });
    if (doomed.length) await storage.remove(doomed.map(({ key }) => key));
  };
  return {
    ...(options.whenQuiet ? { whenQuiet: options.whenQuiet } : {}),
    fence: (viewer) => {
      const started = invalidations;
      return serial(async () => {
        const currentFence = checkpointFence(await storage.fences(), viewer);
        return blocked(viewer, started) ? -1 : currentFence;
      });
    },
    latestShell: (deploymentId, onReading) =>
      withRead(async (startedRemovalGen) => {
        const started = invalidations;
        // Until the index is read, any viewer in this search can own the newest shell.
        if (
          [...revoking.values()].some(
            (scope) =>
              deploymentId === undefined ||
              scope.deploymentId === undefined ||
              scope.deploymentId === deploymentId,
          )
        )
          return null;
        const newest = (await keys("shell"))
          .filter(
            (entry) =>
              entry.scopeKey === "shell" &&
              (!deploymentId || entry.deploymentId === deploymentId) &&
              !removed(entry, startedRemovalGen),
          )
          .sort((a, b) => b.savedAt - a.savedAt)[0];
        if (!newest || blocked(newest, started) || removed(newest, startedRemovalGen)) return null;
        const { deploymentId: home, viewerId, epoch } = newest;
        onReading?.({ deploymentId: home, viewerId, epoch });
        const held = await current(parse(await storage.read(newest.key)));
        return held?.kind === "shell" &&
          !blocked(newest, started) &&
          !removed(newest, startedRemovalGen)
          ? held
          : null;
      }),
    load: (scope) =>
      withRead(async (startedRemovalGen) => {
        // The client before this one may still be writing what was last done to its tabs.
        if (scope.scopeKey === "tabs") await serial(async () => undefined);
        const started = invalidations;
        if (blocked(scope, started)) return null;
        const threadId = scope.scopeKey.startsWith("thread:")
          ? scope.scopeKey.slice("thread:".length)
          : undefined;
        const key =
          threadId !== undefined || scope.scopeKey === "shell" || scope.scopeKey === "tabs"
            ? storageKey(scope, threadId ?? null)
            : (await keys()).find(
                (key) =>
                  key.deploymentId === scope.deploymentId &&
                  key.viewerId === scope.viewerId &&
                  key.epoch === scope.epoch &&
                  key.scopeKey === scope.scopeKey,
              )?.key;
        const parsedKey = key ? parseKey(key) : null;
        if (!key || !parsedKey || blocked(scope, started) || removed(parsedKey, startedRemovalGen))
          return null;
        const held = await current(parse(await storage.read(key)));
        if (!held || blocked(scope, started) || removed(parsedKey, startedRemovalGen)) return null;
        const { fence: _fence, ...checkpoint } = held;
        return checkpoint as PersonalStreamCheckpoint;
      }),
    async commit(checkpoint, isCurrent, fence, session, prepared) {
      if (!isCurrent()) return false;
      const payload =
        prepared?.checkpoint === checkpoint && prepared.fence === fence
          ? prepared
          : preparePersonalCheckpoint(checkpoint, fence);
      if (!payload) return false;
      const { scope } = checkpoint;
      const key = storageKey(scope, threadOf(scope.scopeKey, checkpoint));
      return serial(async () => {
        if (!isCurrent()) return false;
        const written = await storage.write(
          key,
          payload.value,
          { deploymentId: scope.deploymentId, viewerId: scope.viewerId, fence, session, isCurrent },
          payload.bytes,
        );
        if (written) await evict(key);
        return written;
      });
    },
    remove: (scope) =>
      removeWhere(
        (key) =>
          key.deploymentId === scope.deploymentId &&
          key.viewerId === scope.viewerId &&
          key.epoch === scope.epoch &&
          key.scopeKey === scope.scopeKey,
      ),
    removeThread: (identity, threadId) =>
      removeWhere(
        (key) =>
          key.deploymentId === identity.deploymentId &&
          key.viewerId === identity.viewerId &&
          key.epoch === identity.epoch &&
          key.threadId === threadId,
      ),
    removeViewer: (identity) =>
      clearWhere(
        (key) => key.deploymentId === identity.deploymentId && key.viewerId === identity.viewerId,
        { deploymentId: identity.deploymentId, viewerId: identity.viewerId },
      ),
    removeHistory: (identity) =>
      removeWhere(
        (key) =>
          key.deploymentId === identity.deploymentId &&
          key.viewerId === identity.viewerId &&
          key.scopeKey !== "tabs",
      ),
    removeDeployment: (deploymentId) =>
      clearWhere((key) => key.deploymentId === deploymentId, { deploymentId }),
    clear: () => clearWhere(() => true, {}),
  };
}
