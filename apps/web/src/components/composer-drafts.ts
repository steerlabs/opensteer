import {
  assertDraftLogin,
  changedTaskDraft,
  DraftPickSchema,
  keptPick,
  samePick,
  messageStorageFingerprint,
  WorkspaceDraftTargetSchema,
  type DraftPick,
} from "@opensteer/client/host";
import { withPlace } from "@opensteer/client/composer-shelf";
import {
  browserDraftHandoffKey,
  mutateBrowserMessageRecord,
  storageUnavailable,
} from "../host/message-outbox-records.js";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  ContentPartSchema,
  PlaceContentPartSchema,
  type ArtifactContentPart,
  type ContentPart,
  type PlaceContentPart,
} from "@opensteer/core";

/**
 * What a person has written and not sent, kept on this device so leaving a
 * composer never costs it. Each draft is its own storage entry, read straight
 * from storage, so windows share drafts without overwriting each other's.
 *
 * A composer owns its live draft and writes it through here on every change;
 * while it is open, its row in the sidebar holds still (see `open`).
 * Deferred input reserves the draft's edit ID, even while empty. Closing an
 * editor leaves that ID current. Discard and send cleanup retire it in the
 * same commit order as edits. A completion can only merge into its own ID.
 */

// Tabs on the previous release retain their existing draft behavior until they reload.
const prefix = "opensteer:composer-draft:v1:";

const QuoteSchema = z.object({
  attribution: z.string(),
  excerpt: z.string(),
  messageId: z.string(),
});

const FileSchema = z.object({
  mediaType: z.string(),
  name: z.string(),
  /** Null until the Host holds every byte; such a file has to be added again after a reload. */
  part: ContentPartSchema.refine(
    (part: ContentPart): part is ArtifactContentPart => part.type === "artifact",
  ).nullable(),
  /** How the message names a file too large to attach, once it is in the task's folder. */
  mention: z.string().optional(),
  /** The destination where this relative link was uploaded. Older drafts omit it. */
  mentionPlace: z.string().optional(),
  sizeBytes: z.number(),
});

/**
 * What surrounds the words may stop parsing as those shapes change, and costs
 * only itself: a person's words are never lost to a release reading them.
 */
const DraftSchema = z.object({
  files: z.array(FileSchema).catch([]),
  editId: z.string().optional(),
  editReserved: z.literal(true).optional(),
  revision: z.string().optional(),
  replyScope: z.string().optional(),
  workspaceTarget: WorkspaceDraftTargetSchema.optional(),
  /** Absent while an untouched draft still follows the place in front. */
  places: z.array(PlaceContentPartSchema).optional().catch(undefined),
  quote: QuoteSchema.nullable().catch(null),
  /** Why a send was refused after its composer closed, until the draft is opened. */
  refusal: z.string().optional(),
  recoveredSendKeys: z.array(z.string().max(255)).max(40).optional(),
  /** The AI picked for this message. Alone it is kept, but it is nothing written. */
  pick: DraftPickSchema.optional().catch(undefined),
  text: z.string(),
  updatedAt: z.number(),
});

export type DraftFile = z.infer<typeof FileSchema>;
export type ComposerDraft = Omit<z.infer<typeof DraftSchema>, "files" | "pick" | "places"> & {
  readonly pick?: DraftPick | undefined;
  readonly files: readonly DraftFile[];
  readonly places?: readonly PlaceContentPart[] | undefined;
};

/** Home's own unsent draft: the one new task it keeps until sent. */
export const homeDraftId = "home";
/** The draft a personal manager is set up from: a new task with this one is the manager's. */
export const managerDraftId = "manager";

export type ComposerDraftTarget =
  | { readonly kind: "task"; readonly draftId: string }
  | { readonly kind: "thread"; readonly threadId: string };

export interface ComposerDraftScope {
  readonly deploymentId: string;
  readonly userId: string;
}

/** Something a closed composer still owed its draft, such as a send refused after it left. */
export interface ReturnedToDraft {
  readonly files?: readonly DraftFile[];
  readonly edit: (text: string) => string;
  readonly places?: readonly PlaceContentPart[];
  readonly quote?: z.infer<typeof QuoteSchema> | null;
  /** Why it came back, shown when the draft is read. */
  readonly reason?: string;
  readonly pick?: DraftPick | undefined;
}

export interface TaskDraftRow {
  readonly draftId: string;
  readonly refused: boolean;
  readonly title: string;
}

/** What the sidebar shows of the drafts in one Deployment, for one person. */
export interface ComposerDraftIndex {
  readonly replies: ReadonlySet<string>;
  readonly tasks: readonly TaskDraftRow[];
}

const emptyIndex: ComposerDraftIndex = { replies: new Set(), tasks: [] };

function scopePrefix({ deploymentId, userId }: ComposerDraftScope): string {
  return `${prefix}${encodeURIComponent(deploymentId)}:${encodeURIComponent(userId)}:`;
}

export function composerDraftKey(scope: ComposerDraftScope, target: ComposerDraftTarget): string {
  const name =
    target.kind === "task"
      ? `task:${encodeURIComponent(target.draftId)}`
      : `thread:${encodeURIComponent(target.threadId)}`;
  return `${scopePrefix(scope)}${name}`;
}

/** The key for a signed-in composer, or null before the Host has confirmed who that is. */
export function composerDraftKeyFor(
  deploymentId: string | null | undefined,
  userId: string | null | undefined,
  target: ComposerDraftTarget,
): string | null {
  return deploymentId && userId ? composerDraftKey({ deploymentId, userId }, target) : null;
}

function blank(): ComposerDraft {
  return { files: [], quote: null, text: "", updatedAt: 0 };
}

/** Whether a draft holds anything the person put there: words, a file, a quote or a place. */
export function holdsContent(draft: ComposerDraft): boolean {
  return (
    draft.text.trim().length > 0 ||
    draft.quote !== null ||
    draft.files.length > 0 ||
    (draft.places ?? []).some((place) => !isAutomatic(place))
  );
}

/** Whether two drafts say the same thing; being looked at is not an edit. */
function sameDraft(first: ComposerDraft, second: ComposerDraft): boolean {
  const content = ({ updatedAt: _updatedAt, revision: _revision, ...draft }: ComposerDraft) =>
    JSON.stringify(Object.entries(draft).sort(([a], [b]) => a.localeCompare(b)));
  return content(first) === content(second);
}

function isAutomatic(place: PlaceContentPart): boolean {
  return place.type === "browser-page" && place.auto === true;
}

function rowTitle(draft: ComposerDraft): string {
  const line = draft.text.trim().split("\n", 1)[0]?.trim();
  if (line) return line;
  if (draft.files.length > 0)
    return draft.files.length === 1 ? draft.files[0]!.name : `${draft.files.length} files`;
  if (draft.quote) return `Reply to ${draft.quote.attribution}`;
  return "Draft";
}

export type DraftStorage = Pick<Storage, "getItem" | "key" | "removeItem" | "setItem"> & {
  readonly length: number;
};

export function createComposerDraftStore(
  resolveStorage: () => DraftStorage | null,
  now: () => number = Date.now,
) {
  /** Drafts storage refused: they last until this window closes. */
  const unsaved = new Map<string, string>();
  /** Composers open right now; their rows hold still until they close. */
  const opened = new Map<string, { count: number; revision: string | undefined }>();
  const receivers = new Map<string, (returned: ReturnedToDraft) => void>();
  const listeners = new Set<() => void>();
  const contentListeners = new Set<() => void>();
  const indexes = new Map<string, ComposerDraftIndex>();

  const storage = (): DraftStorage | null => {
    try {
      return resolveStorage();
    } catch {
      return null;
    }
  };

  const publishContent = (): void => {
    for (const listener of contentListeners) listener();
  };

  const publish = (): void => {
    indexes.clear();
    for (const listener of listeners) listener();
    publishContent();
  };

  const parse = (raw: string | null): ComposerDraft | null => {
    if (raw === null) return null;
    try {
      const result = DraftSchema.safeParse(JSON.parse(raw));
      if (!result.success) return null;
      const revision = result.data.revision ?? messageStorageFingerprint(raw);
      return { ...result.data, editId: result.data.editId ?? revision, revision };
    } catch {
      return null;
    }
  };

  const read = (key: string): ComposerDraft | null => {
    const held = unsaved.get(key);
    if (held !== undefined) return parse(held);
    try {
      return parse(storage()?.getItem(key) ?? null);
    } catch {
      return null;
    }
  };

  const keys = (start: string): readonly string[] => {
    const found = new Set([...unsaved.keys()].filter((key) => key.startsWith(start)));
    const store = storage();
    try {
      for (let index = 0; store && index < store.length; index += 1) {
        const key = store.key(index);
        if (key?.startsWith(start)) found.add(key);
      }
    } catch {
      // Storage that cannot be listed leaves only what this window holds.
    }
    return [...found];
  };

  // A text edit and an upload save independently, but they belong to the
  // same revision. Never merge either into an unseen edit from another tab.
  const changed = (key: string, draft: ComposerDraft | null): boolean => {
    const editor = opened.get(key);
    return !!editor && !!draft && holdsContent(draft) && editor.revision !== draft.revision;
  };

  const remove = (key: string): boolean => {
    try {
      const store = storage();
      if (!store) return false;
      store.removeItem(key);
      unsaved.delete(key);
      return true;
    } catch {
      return false;
    }
  };

  /** False when storage refused it: the draft then lasts only as long as this window. */
  const write = (
    key: string,
    draft: ComposerDraft,
    keepUnsaved = true,
    preserveRevision = false,
  ): boolean => {
    const previous = read(key);
    const payload = (value: ComposerDraft) =>
      JSON.stringify([
        value.text,
        value.quote?.messageId,
        value.places ?? [],
        value.files,
        value.recoveredSendKeys ?? [],
        value.workspaceTarget,
      ]);
    const revision = preserveRevision
      ? draft.revision
      : previous && previous.editId === draft.editId && payload(previous) === payload(draft)
        ? previous.revision
        : undefined;
    const revised = {
      ...draft,
      editId: draft.editId ?? globalThis.crypto.randomUUID(),
      revision: revision ?? globalThis.crypto.randomUUID(),
      replyScope: revision ? draft.replyScope : undefined,
    };
    const value = JSON.stringify(revised);
    let saved = true;
    try {
      const store = storage();
      if (!store) throw new Error("No storage.");
      store.setItem(key, value);
      unsaved.delete(key);
    } catch {
      if (!keepUnsaved) return false;
      unsaved.set(key, value);
      saved = false;
    }
    // Saving metadata such as the model pick does not bring a remote edit
    // into the composer.
    const editor = opened.get(key);
    if (editor && !preserveRevision) editor.revision = revised.revision;
    return saved;
  };

  const clear = (key: string, pick?: DraftPick): boolean => {
    const recoveredSendKeys = read(key)?.recoveredSendKeys;
    const saved =
      recoveredSendKeys?.length || pick
        ? write(key, { ...blank(), updatedAt: now(), recoveredSendKeys, pick }, false)
        : remove(key);
    if (saved) publish();
    return saved;
  };

  const buildIndex = (scope: ComposerDraftScope): ComposerDraftIndex => {
    const start = scopePrefix(scope);
    const tasks: (TaskDraftRow & { readonly updatedAt: number })[] = [];
    const replies = new Set<string>();
    for (const key of keys(start)) {
      const draft = read(key);
      const name = key.slice(start.length);
      if (!draft || !holdsContent(draft)) continue;
      const open = opened.has(key);
      if (name.startsWith("thread:")) {
        if (!open) replies.add(decodeURIComponent(name.slice("thread:".length)));
      } else if (name.startsWith("task:")) {
        tasks.push({
          draftId: decodeURIComponent(name.slice("task:".length)),
          refused: draft.refusal !== undefined,
          title: rowTitle(draft),
          updatedAt: draft.updatedAt,
        });
      }
    }
    tasks.sort((first, second) => second.updatedAt - first.updatedAt);
    return tasks.length === 0 && replies.size === 0 ? emptyIndex : { replies, tasks };
  };

  const durableDraft = (key: string): ComposerDraft | null => {
    const store = storage();
    if (!store) throw storageUnavailable();
    return parse(store.getItem(key));
  };

  return {
    changed,
    clear,
    durableDraft,
    reserveEdit(key: string, expectedEditId?: string): string | null {
      const held = read(key);
      if (expectedEditId !== undefined && held?.editId !== expectedEditId) return null;
      if (held?.editReserved) return held.editId!;
      const editId = held?.editId ?? globalThis.crypto.randomUUID();
      return write(key, { ...(held ?? blank()), editId, editReserved: true }, true, true)
        ? editId
        : null;
    },
    /** The login that sends this revision, so another one never sends it again. */
    bindSend(key: string, scope: string, revision: string): void {
      const draft = durableDraft(key);
      if (draft?.revision !== revision) throw changedTaskDraft();
      assertDraftLogin(draft.replyScope, scope);
      if (
        draft.replyScope === undefined &&
        !write(key, { ...draft, replyScope: scope }, false, true)
      )
        throw storageUnavailable();
    },
    /** Replaces the pick while it still is `expected`. It is no part of the draft's revision. */
    writePick(key: string, pick: DraftPick | undefined, expected: DraftPick | undefined): boolean {
      const held = read(key);
      if (!samePick(held?.pick, expected)) return false;
      const saved =
        pick || (held && (holdsContent(held) || held.editReserved || held.recoveredSendKeys))
          ? write(key, { ...(held ?? blank()), pick }, true, held !== null)
          : remove(key);
      publishContent();
      return saved;
    },
    /** Forgets every draft on this device; signing out leaves nothing behind. */
    clearAll(): void {
      for (const key of keys(prefix)) remove(key);
      publish();
    },

    /** Begun drafts kept on this device, or null when storage cannot be read. */
    countAll(): number | null {
      const store = storage();
      const found = new Set([...unsaved.keys()].filter((key) => key.startsWith(prefix)));
      if (store) {
        try {
          for (let i = 0; i < store.length; i += 1) {
            const key = store.key(i);
            if (key?.startsWith(prefix)) found.add(key);
          }
        } catch {
          // Storage denied listing, so the draft count is not sure.
          return null;
        }
      } else if (found.size === 0) return null;
      return [...found].filter((key) => {
        const draft = read(key);
        return draft !== null && holdsContent(draft);
      }).length;
    },

    index(scope: ComposerDraftScope): ComposerDraftIndex {
      const start = scopePrefix(scope);
      const cached = indexes.get(start);
      if (cached) return cached;
      const built = buildIndex(scope);
      indexes.set(start, built);
      return built;
    },

    /**
     * A composer has this draft on screen. While it stays open its edits do not
     * reach the sidebar, so typing never redraws it; the row catches up on leaving.
     */
    open(key: string, receive?: (returned: ReturnedToDraft) => void): () => void {
      const editor = opened.get(key) ?? { count: 0, revision: read(key)?.revision };
      editor.count++;
      opened.set(key, editor);
      if (receive) receivers.set(key, receive);
      publish();
      return () => {
        if (--editor.count === 0) opened.delete(key);
        if (receive && receivers.get(key) === receive) receivers.delete(key);
        publish();
      };
    },

    read,

    /**
     * Lays a draft down. An open composer is handed `returned` to merge into what
     * it holds, or else the whole draft, exactly as it was.
     */
    restore(key: string, draft: ComposerDraft, returned?: ReturnedToDraft): boolean {
      const saved = write(key, draft, false, returned === undefined);
      const editor = opened.get(key);
      if (saved && editor) editor.revision = read(key)?.revision;
      if (saved)
        receivers.get(key)?.(
          returned ?? {
            edit: () => draft.text,
            files: draft.files,
            ...(draft.places ? { places: draft.places } : {}),
            quote: draft.quote,
          },
        );
      publish();
      return saved;
    },

    /**
     * Commit the returned input before refreshing any editor showing it.
     */
    handBack(key: string, returned: ReturnedToDraft, expectedEditId?: string): boolean {
      const held = read(key);
      if (expectedEditId !== undefined && held?.editId !== expectedEditId) return false;
      const draft = held ?? blank();
      const places = returned.places?.reduce<readonly PlaceContentPart[]>(
        withPlace,
        draft.places ?? [],
      );
      const saved = write(key, {
        ...draft,
        ...(returned.files?.length ? { files: [...returned.files, ...draft.files] } : {}),
        ...(places ? { places } : {}),
        quote: returned.quote ?? draft.quote,
        pick: draft.pick ?? returned.pick,
        ...(returned.reason === undefined ? {} : { refusal: returned.reason }),
        text: returned.edit(draft.text),
        updatedAt: now(),
      });
      if (saved) receivers.get(key)?.(returned);
      publish();
      return saved;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Content becoming empty or nonempty, including edits in an open composer. */
    subscribeContent(listener: () => void): () => void {
      contentListeners.add(listener);
      return () => contentListeners.delete(listener);
    },

    /** Another window changed a draft: its rows are stale, and nothing else is cached. */
    invalidate: publish,

    /**
     * Merges a change into a draft, removing it once nothing is left to keep.
     * An open draft is being read, so a refusal waiting on it is answered.
     * False when storage refused it.
     */
    update(
      key: string,
      change: Partial<Omit<ComposerDraft, "refusal" | "updatedAt">>,
      expectedEditId?: string,
    ): boolean {
      const current = read(key);
      if (changed(key, current)) return false;
      if (expectedEditId !== undefined && current?.editId !== expectedEditId) return false;
      const open = opened.has(key);
      const heldContent = current !== null && holdsContent(current);
      const { refusal, ...kept } = current ?? blank();
      const draft = DraftSchema.parse({
        ...kept,
        ...(refusal !== undefined && !open ? { refusal } : {}),
        ...change,
      });
      if (!holdsContent(draft)) {
        if (current === null) return true;
        let saved = true;
        if (draft.pick || draft.editReserved || draft.recoveredSendKeys?.length) {
          saved = write(key, {
            ...draft,
            text: "",
            files: [],
            places: [],
            quote: null,
            workspaceTarget: undefined,
            updatedAt: now(),
          });
        } else {
          saved = remove(key);
          if (!saved) unsaved.set(key, JSON.stringify(draft));
        }
        if (!open || refusal !== undefined || (key.includes(":thread:") && heldContent)) publish();
        else if (heldContent) publishContent();
        return saved;
      }
      if (current !== null && sameDraft(draft, current) && !unsaved.has(key)) return true;
      const saved = write(key, { ...draft, updatedAt: now() });
      if (!open || refusal !== undefined || (key.includes(":thread:") && !heldContent)) publish();
      else if (!heldContent) publishContent();
      return saved;
    },
  };
}

function browserStorage(): DraftStorage | null {
  return typeof localStorage === "undefined" ? null : localStorage;
}

/** Draft writers hold the same IndexedDB write transaction as the outbox's revision check. */
export function transactionalComposerDrafts(
  drafts: ReturnType<typeof createComposerDraftStore>,
  mutate: (
    key: string,
    edit: (raw: string | null) => string | null,
  ) => Promise<unknown> = mutateBrowserMessageRecord,
) {
  const transaction = async <T>(edit: (store: typeof drafts) => T): Promise<T> => {
    let result!: T;
    await mutate("composer-draft-transaction", (raw) => {
      result = edit(drafts);
      return raw;
    });
    return result;
  };
  const handoff = async <T>(
    key: string,
    edit: (receipt: string | null) => [T, boolean],
  ): Promise<T> => {
    let result!: T;
    await mutate(browserDraftHandoffKey(key), (receipt) => {
      const [value, cleared] = edit(receipt);
      result = value;
      return cleared ? null : receipt;
    });
    return result;
  };
  const write = (edit: (store: typeof drafts) => boolean) => transaction(edit).catch(() => false);
  return {
    ...drafts,
    transaction,
    reserveEdit: (...args: Parameters<typeof drafts.reserveEdit>) =>
      transaction((store) => store.reserveEdit(...args)),
    update: (...args: Parameters<typeof drafts.update>) => write((store) => store.update(...args)),
    clear: (...args: Parameters<typeof drafts.clear>) => write((store) => store.clear(...args)),
    writePick: (...args: Parameters<typeof drafts.writePick>) =>
      write((store) => store.writePick(...args)),
    discard: (key: string, revision: string | undefined) =>
      handoff<"discarded" | "queued" | "changed" | "unavailable">(key, (receipt) => {
        const draft = drafts.read(key);
        if (draft?.revision !== revision) return ["changed", false];
        if (draft?.revision === receipt) return ["queued", false];
        const cleared = drafts.clear(key);
        return [cleared ? "discarded" : "unavailable", cleared];
      }).catch(() => "unavailable" as const),
    /** Clears the revision the outbox now holds. A pick made since it was sent is for the next one. */
    consume: (
      key: string,
      revision: string,
      assertCurrent: () => void,
      sent: DraftPick | undefined,
    ) =>
      handoff(key, () => {
        assertCurrent();
        const held = drafts.durableDraft(key);
        const later = samePick(held?.pick, sent) ? undefined : held?.pick;
        const cleared = held?.revision === revision && drafts.clear(key, later);
        return [cleared, cleared];
      }).catch(() => false),
    clearAll: () => transaction((store) => store.clearAll()),
    restore: (...args: Parameters<typeof drafts.restore>) =>
      write((store) => store.restore(...args)),
    handBack: (key: string, returned: ReturnedToDraft, expectedEditId?: string) =>
      handoff(key, (receipt) => [
        drafts.read(key)?.revision !== receipt && drafts.handBack(key, returned, expectedEditId),
        false,
      ]),
    /** Puts what one draft holds into another and clears it in one step, so asked twice it moves once. */
    move: (from: string, to: string, join: (held: string, written: string) => string) =>
      handoff(to, (receipt) => [
        drafts.read(to)?.revision !== receipt && moveDraft(drafts, from, to, join),
        false,
      ]),
    /**
     * Moves a draft to where nothing is written yet, or else to one of its own: words and files of
     * one task never go out with another's.
     */
    moveApart: (from: string, to: string, own: string) =>
      handoff(to, () => {
        const held = drafts.read(to);
        const taken = held !== null && holdsContent(held);
        // A key pressed in an open composer this moment is kept, though it is not saved yet.
        const join = (typed: string, written: string) =>
          [typed, written].filter((words) => words.trim()).join("\n\n");
        return [moveDraft(drafts, from, taken ? own : to, join), false];
      }),
  };
}

function moveDraft(
  drafts: ReturnType<typeof createComposerDraftStore>,
  from: string,
  to: string,
  join: (held: string, written: string) => string,
): boolean {
  const written = drafts.read(from);
  return (
    written !== null &&
    holdsContent(written) &&
    drafts.handBack(to, {
      edit: (held) => join(held, written.text),
      files: written.files,
      ...(written.places ? { places: written.places } : {}),
      quote: written.quote,
    }) &&
    drafts.clear(from)
  );
}

export const composerDrafts = transactionalComposerDrafts(createComposerDraftStore(browserStorage));

/** The AI picked in one draft, and how a picker replaces it. */
export function useDraftPick(key: string | null) {
  const read = useCallback(() => {
    const pick = key ? composerDrafts.read(key)?.pick : undefined;
    return pick ? JSON.stringify(pick) : null;
  }, [key]);
  const saved = useSyncExternalStore(composerDrafts.subscribeContent, read, read);
  // On screen as it is picked, while it is being saved.
  const [saving, setSaving] = useState<{ key: string; pick: DraftPick | undefined } | null>(null);
  return useMemo(
    () => ({
      pick:
        saving && saving.key === key
          ? saving.pick
          : saved === null
            ? undefined
            : (JSON.parse(saved) as DraftPick),
      write: (next: DraftPick | undefined, expected: DraftPick | undefined) => {
        if (!key) return;
        const change = { key, pick: next && keptPick(next) };
        setSaving(change);
        void composerDrafts
          .writePick(key, change.pick, expected)
          .finally(() => setSaving((current) => (current === change ? null : current)));
      },
    }),
    [key, saved, saving],
  );
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith(prefix)) composerDrafts.invalidate();
  });
}

/** The drafts the sidebar shows, redrawn only when a row changes. */
export function useComposerDraftIndex(
  deploymentId: string | null | undefined,
  userId: string | null | undefined,
): ComposerDraftIndex {
  const snapshot = useCallback(
    () => (deploymentId && userId ? composerDrafts.index({ deploymentId, userId }) : emptyIndex),
    [deploymentId, userId],
  );
  return useSyncExternalStore(composerDrafts.subscribe, snapshot, snapshot);
}
