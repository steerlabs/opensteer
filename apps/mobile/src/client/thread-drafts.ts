import { hostApi } from "@opensteer/protocol";
import type { MessageOutboxOptions } from "@opensteer/client/host";
import {
  assertDraftReplyLogin,
  changedTaskDraft,
  draftReplySendKey,
  messageDraftParts,
  messageStorageFingerprint,
  sameWorkspaceTarget,
  WorkspaceDraftTargetSchema,
  type StoredMessage,
} from "@opensteer/client/host";
import {
  clientScopeKey,
  ClientOperationError,
  type ClientScope,
} from "@opensteer/client/connections";
import type { PrivateFilesystem } from "@opensteer/client/connections";
import { withPlace } from "@opensteer/client/composer-shelf";
import {
  CompactionSendChoiceSchema,
  ContentPartSchema,
  ModelSelectionSchema,
  PlaceContentPartSchema,
  TaskGroupIdSchema,
  ThreadAccessModeSchema,
  type BrowserPageContentPart,
  type PlaceContentPart,
} from "@opensteer/core";
import { homeDraftId } from "../home/home-draft.js";
import type { FirstMessageAttachmentDraftScope } from "../platform/attachment-draft-scope.js";
import { insertDictationText } from "@opensteer/client/dictation";
import { z } from "zod";

/**
 * A first-message claim atomically consumes one draft revision and holds a
 * frozen creation and message for its sign-in. After restart it replays those
 * keys until the outbox owns the message, or restores after a definite refusal.
 * A reply leaves its revision in the draft until the outbox records the send.
 * Deferred input belongs to the draft until discard or send cleanup. All live
 * editors share this store, and their callbacks cannot outlive the app process.
 */

const maxTaskStartRecords = 48;
const maxDraftCharacters = 16_000;
const maxDraftAttachments = 10;
/** The places one draft carries: every tab, app and phone a person would name in one message. */
export const maxDraftPlaces = 16;
// A hard file cap covers escaped text, keys and metadata, and is the only bound
// on how many drafts a phone keeps. Drafts and messages share it: a write past
// it is refused and the composer says so, rather than dropping an older draft.
const maxDraftFileBytes = 10 * 1_024 * 1_024;

const DraftAttachmentsSchema = z
  .array(
    z
      .strictObject({
        attachmentId: z.string().min(1).max(200).nullable(),
        localUri: z.string().min(1).max(2_048).nullable(),
        mediaType: z.string().min(1).max(255),
        name: z.string().min(1).max(255),
        sizeBytes: z.number().int().nonnegative(),
        status: z.enum(["staged", "uploading", "ready", "error"]),
      })
      .refine((attachment) => attachment.localUri !== null || attachment.attachmentId !== null),
  )
  .max(maxDraftAttachments);
const LegacyDraftSchema = z.strictObject({
  attachments: DraftAttachmentsSchema.optional(),
  text: z.string().max(maxDraftCharacters),
  updatedAt: z.string().min(1).max(40),
});
/**
 * The update a draft answers. Only `messageId` is ever sent: the Host resolves
 * the quote under this reader's own authority, and the excerpt is here so the
 * chip survives a restart without the phone asserting anything about it.
 */
const DraftQuoteSchema = z.strictObject({
  attribution: z.string().min(1).max(200),
  excerpt: z.string().max(400),
  messageId: z.string().min(1).max(200),
});
/**
 * The one page a draft or a message in flight kept before either could carry
 * several places. A file written then is still read, into `places`.
 */
const LegacyBrowserPageSchema = ContentPartSchema.refine(
  (part): part is BrowserPageContentPart => part.type === "browser-page",
  "A message keeps only a browser page here.",
);
/**
 * The places a message includes — browser pages, Mac apps and phones — as the
 * message's own content parts, under the limits the Host holds them to. On a
 * draft they are what Ask, `+`, `@` or the places sheet put there; on a
 * message in flight they are frozen with it, so a retry includes the same
 * places even after the browser has moved on.
 */
const DraftPlacesSchema = z.array(PlaceContentPartSchema).max(maxDraftPlaces);

/** A legacy `page` and today's `places`, read as `places` alone; none is no field at all. */
function carriedPlaces<Value extends object>(
  value: Value & {
    readonly legacy: BrowserPageContentPart | undefined;
    readonly places: readonly PlaceContentPart[] | undefined;
  },
): Omit<Value, "legacy" | "places"> & { places?: PlaceContentPart[] } {
  const { legacy, places, ...rest } = value;
  const carried = places ?? (legacy === undefined ? [] : [legacy]);
  return carried.length > 0 ? { ...rest, places: [...carried] } : rest;
}

// Fields a draft gained later are optional under the same schema version: a
// file written before them still parses, and an older release, which refuses
// fields it does not know, loses the file only once a draft uses one.
const DraftUserSchema = z.string().min(1).max(200);
const DraftSchema = LegacyDraftSchema.extend({
  workspaceTarget: WorkspaceDraftTargetSchema.optional(),
  revision: z.string().optional(),
  replyScope: z.string().min(1).max(2048).optional(),
  recoveredSendKeys: z.array(z.string().max(255)).max(40).optional(),
  page: LegacyBrowserPageSchema.optional(),
  places: DraftPlacesSchema.optional(),
  quote: DraftQuoteSchema.optional(),
  userId: DraftUserSchema,
}).transform(({ page, places, ...draft }) => carriedPlaces({ ...draft, legacy: page, places }));

/**
 * One message in flight. Every field is part of what was sent: replaying it
 * with anything else changed would be a different message under a key the Host
 * has already accounted for.
 */
const PendingArtifactSchema = z.strictObject({
  type: z.literal("artifact"),
  artifactId: z.string().min(1).max(200),
  name: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(255),
  sizeBytes: z.number().int().min(0).optional(),
});
const LegacyTaskStartRecordSchema = z.strictObject({
  attachments: z.array(PendingArtifactSchema).max(20).optional(),
  createdAt: z.string().min(1).max(40),
  idempotencyKey: z.string().min(1).max(200),
  /** App-private copies paired by index with attachments; never sent to Host. */
  localUris: z.array(z.string().min(1).max(2_048).nullable()).max(10).optional(),
  text: z.string().max(maxDraftCharacters),
  threadId: z.string().min(1).max(200),
});
/**
 * The Thread a first message starts, when it was written before that Thread
 * existed: the whole creation command, under its own key. A retry repeats it
 * exactly, so a creation whose answer was lost is answered with the Thread the
 * Host already made rather than making a second one.
 */
const TaskStartParametersSchema = z.strictObject({
  accessMode: ThreadAccessModeSchema,
  environmentId: z.string().min(1).max(200),
  groupId: TaskGroupIdSchema.optional(),
  folder: z.string().min(1).max(1_024).optional(),
  harnessInstanceId: z.string().min(1).max(200),
  idempotencyKey: z.string().min(1).max(200),
  modelSelection: ModelSelectionSchema,
  generateTitle: z.literal(true).optional(),
  title: z.string().min(1).max(200),
});
const TaskStartRecordSchema = LegacyTaskStartRecordSchema.extend({
  /** Kept only to restore the original draft after a definite refusal. */
  workspaceTarget: WorkspaceDraftTargetSchema.optional(),
  compaction: CompactionSendChoiceSchema.optional(),
  browserPage: LegacyBrowserPageSchema.optional(),
  places: DraftPlacesSchema.optional(),
  // Every message is sent to be queued. A `steer` record is one an earlier
  // release saved, and it is replayed exactly as it was first sent.
  delivery: z.enum(["queue", "steer"]).default("queue"),
  // Part of what was sent: a replay under the same key must quote the same
  // source, or it is a different message.
  quotedMessageId: z.string().min(1).max(200).optional(),
  start: TaskStartParametersSchema.optional(),
  ownerScope: z.string().min(1).max(2048).optional(),
  /** The task the Host confirmed making, so the handoff is retried without making it again. */
  startedThreadId: z.string().min(1).max(200).optional(),
  replayed: z.literal(true).optional(),
  userId: z.string().min(1).max(200),
})
  .refine(
    (command) =>
      command.text.trim().length > 0 ||
      (command.attachments?.length ?? 0) > 0 ||
      (command.places?.length ?? 0) > 0 ||
      command.browserPage !== undefined,
  )
  .refine(
    (command) =>
      command.localUris === undefined ||
      command.localUris.length === (command.attachments?.length ?? 0),
    "Saved file copies must match the attachments in their original order.",
  )
  .transform(({ browserPage, places, ...command }) =>
    carriedPlaces({ ...command, legacy: browserPage, places }),
  );

const DraftKeySchema = z.string().min(1).max(200);
const DraftFileSchema = z.strictObject({
  drafts: z.record(DraftKeySchema, DraftSchema),
  pending: z.record(DraftKeySchema, TaskStartRecordSchema),
  schemaVersion: z.literal(4),
});

/**
 * Schema 3 could also hold a steering decision: an answer to an approval and
 * the message that followed it, both fixed before either was sent. The record
 * lived only until that message was claimed, and the message is dispatched
 * only after its claim, so its key is one the Host has never seen. Its words
 * were what was about to be sent: trimmed, never blank.
 */
const HeldSteerSchema = z.strictObject({
  createdAt: z.string().min(1).max(40),
  draftText: z.string().min(1).max(maxDraftCharacters),
  idempotencyKey: z.string().min(1).max(200),
  messageIdempotencyKey: z.string().min(1).max(200),
  optionId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
  text: z
    .string()
    .min(1)
    .max(maxDraftCharacters)
    .refine((text) => text.trim() === text),
  threadId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
});
const SteeringDraftFileSchema = z.strictObject({
  drafts: z.record(z.string().min(1).max(200), DraftSchema),
  pending: z.record(z.string().min(1).max(200), TaskStartRecordSchema),
  pendingSteers: z.record(z.string().min(1).max(200), HeldSteerSchema),
  schemaVersion: z.literal(3),
});

export type ThreadDraft = z.output<typeof DraftSchema>;
export type ThreadDraftQuote = z.infer<typeof DraftQuoteSchema>;
export const DraftEditTargetSchema = z.strictObject({
  deploymentId: z.string(),
  userId: z.string(),
  threadId: z.string(),
  editId: z.uuid(),
});
type DraftEditTarget = z.infer<typeof DraftEditTargetSchema>;
type DeferredDraftChange = Partial<Pick<ThreadDraft, "attachments" | "places" | "quote" | "text">>;
export type CompleteDraftEdit = (
  change: (draft: ThreadDraft | null) => DeferredDraftChange | null,
) => Promise<boolean>;
export function threadDraftRevision(draft: ThreadDraft | null): string | null {
  return draft ? (draft.revision ?? messageStorageFingerprint(JSON.stringify(draft))) : null;
}
export type DraftAttachment = NonNullable<ThreadDraft["attachments"]>[number];
export type TaskStartRecord = z.output<typeof TaskStartRecordSchema>;
export type TaskStartParameters = z.infer<typeof TaskStartParametersSchema>;

const newTaskKeyPrefix = "new-task:";
const dictatedKeyPrefix = "dictated:";

/** The key of a new task's draft, under an id made on this phone. */
export function newTaskDraftKey(draftId: string): string {
  return `${newTaskKeyPrefix}${draftId}`;
}

/** Threads with an unsent reply on one reader's Deployment. */
export interface DraftSummary {
  readonly threadIds: ReadonlySet<string>;
}

export function threadDraftKey(deploymentId: string, userId: string, threadId: string): string {
  return `${deploymentId}:${userId}:${threadId}`;
}

export const noDrafts: DraftSummary = { threadIds: new Set() };

export function sameDraftSummary(left: DraftSummary, right: DraftSummary): boolean {
  return (
    left.threadIds.size === right.threadIds.size &&
    [...left.threadIds].every((id) => right.threadIds.has(id))
  );
}

/** What a composer knows; the store stamps the time it was claimed. */
export type TaskStartInput = Omit<
  TaskStartRecord,
  "createdAt" | "delivery" | "startedThreadId" | "userId"
>;

/**
 * A schema 3 file without its steering decisions. Typing no longer answers an
 * approval, so a held decision is dropped rather than replayed: one the Host
 * already took stands, and one it never saw is left to the approval's own
 * buttons. The held words become the ordinary message they were about to be,
 * under the key fixed for them. Files and a quote were still on the draft,
 * to be taken when that message was claimed, so words saved beside them stay
 * there with them for the person to send. The release that wrote the file
 * claimed a Thread's message only by removing its decision, and saved a
 * decision only while no message was owed, so the two never meet here.
 */
function withoutSteeringDecisions(file: z.infer<typeof SteeringDraftFileSchema>): {
  readonly drafts: Map<string, ThreadDraft>;
  readonly pending: Map<string, TaskStartRecord>;
} {
  const drafts = new Map(Object.entries(file.drafts));
  const pending = new Map(Object.entries(file.pending));
  for (const [entryKey, held] of Object.entries(file.pendingSteers)) {
    const draft = drafts.get(entryKey);
    const together = draft?.text === held.draftText;
    if (together && ((draft.attachments?.length ?? 0) > 0 || draft.quote !== undefined)) continue;
    pending.set(
      entryKey,
      TaskStartRecordSchema.parse({
        createdAt: held.createdAt,
        delivery: "queue",
        idempotencyKey: held.messageIdempotencyKey,
        text: held.text,
        threadId: held.threadId,
        userId: held.userId,
      }),
    );
    if (together) drafts.delete(entryKey);
  }
  return { drafts, pending };
}

export interface ThreadDraftStore {
  readonly legacyMessages: NonNullable<MessageOutboxOptions["legacy"]>;
  restoreMessage(
    scope: ClientScope,
    entry: StoredMessage,
    isCurrent?: () => boolean,
  ): Promise<"restored" | "occupied">;
  /** A stable external-store snapshot for every mounted view of these drafts. */
  getVersion(): number;
  subscribe(listener: () => void): () => void;
  getKeyVersion(key: string): number;
  subscribeKey(key: string, listener: () => void): () => void;
  getSummaryVersion(): number;
  subscribeSummary(listener: () => void): () => void;
  /** Makes every edit accepted before the writer drains durable. */
  flush(): Promise<void>;
  /** Everything on disk, read once. Safe to call again; later calls are cheap. */
  load(): Promise<void>;
  /**
   * Records the command and clears that Thread's draft in one write. The
   * caller awaits it before dispatching: a command that is not on disk has not
   * been sent.
   */
  claimTaskStart(
    deploymentId: string,
    userId: string,
    threadId: string,
    command: TaskStartInput,
    expectedRevision?: string | null,
  ): Promise<void>;
  bindTaskStartLogin(
    deploymentId: string,
    userId: string,
    threadId: string,
    expectedIdempotencyKey: string,
    ownerScope: string,
  ): Promise<TaskStartRecord | null>;
  /** Clears only the command that was acknowledged or definitively refused. */
  clearTaskStart(
    deploymentId: string,
    userId: string,
    threadId: string,
    expectedIdempotencyKey?: string,
  ): Promise<boolean>;
  replayTaskStart(scope: ClientScope, threadId: string, id: string): Promise<boolean>;
  restoreRefusedTaskStart(
    scope: ClientScope,
    threadId: string,
    id: string,
    isCurrent: () => boolean,
  ): Promise<boolean>;
  /** Notes the task the Host made for this start, for the record under that key only. */
  recordTaskStarted(
    deploymentId: string,
    userId: string,
    threadId: string,
    expectedIdempotencyKey: string,
    startedThreadId: string,
  ): Promise<void>;
  /** Forgets a draft's content. A message in flight under the same key is left alone. */
  discardDraft(deploymentId: string, userId: string, threadId: string): Promise<void>;
  captureEdit(deploymentId: string, userId: string, threadId: string): DraftEditTarget;
  completeEdit(target: DraftEditTarget, change: Parameters<CompleteDraftEdit>[0]): Promise<boolean>;
  reserveEdit(deploymentId: string, userId: string, threadId: string): CompleteDraftEdit;
  keepDictation(
    target: DraftEditTarget,
    before: string,
    next: string,
    transcript: string,
  ): Promise<boolean>;
  readDictatedText(
    deploymentId: string,
    userId: string,
    threadId: string,
  ): { text: string; unsaved: boolean } | null;
  discardDictatedText(deploymentId: string, userId: string, threadId: string): Promise<void>;
  readDraft(deploymentId: string, userId: string, threadId: string): ThreadDraft | null;
  /** The draft revision a send can claim. The claim itself waits for durability. */
  readSavedDraft(
    deploymentId: string,
    userId: string,
    threadId: string,
  ): Promise<ThreadDraft | null>;
  bindReply(scope: ClientScope, threadId: string, revision: string): Promise<void>;
  consumeReply(
    deploymentId: string,
    userId: string,
    threadId: string,
    revision: string,
  ): Promise<boolean>;
  readDraftSummary(deploymentId: string, userId: string): DraftSummary;
  readTaskStart(deploymentId: string, userId: string, threadId: string): TaskStartRecord | null;
  /** True while words, a quote or places shown in this draft could not be written to disk. */
  readDraftUnsaved(deploymentId: string, userId: string, threadId: string): boolean;
  writeDraft(
    deploymentId: string,
    userId: string,
    threadId: string,
    text: string,
    options?: { readonly debounce?: boolean },
  ): Promise<void>;
  /** Attaches or removes the update this draft answers. Null clears it. */
  writeDraftQuote(
    deploymentId: string,
    userId: string,
    threadId: string,
    quote: ThreadDraftQuote | null,
  ): Promise<void>;
  writeWorkspaceTarget(
    deploymentId: string,
    userId: string,
    threadId: string,
    target: ThreadDraft["workspaceTarget"],
  ): Promise<void>;
  /**
   * The places this draft carries, in order, replacing what it held: none takes
   * every one off. Shown at once and kept across a relaunch, like its words.
   */
  writeDraftPlaces(
    deploymentId: string,
    userId: string,
    threadId: string,
    places: readonly PlaceContentPart[],
  ): Promise<void>;
  writeDraftAttachments(
    deploymentId: string,
    userId: string,
    threadId: string,
    attachments: readonly DraftAttachment[],
    /** The caller's prior strip. When supplied, only its changed keys are written. */
    previous?: readonly DraftAttachment[],
  ): Promise<void>;
}

export function createThreadDraftStore(options: {
  readonly filePath: string;
  readonly now: () => Date;
  readonly privateFiles: PrivateFilesystem;
  /** Waits before each retry of a refused draft edit; tests pass shorter ones. */
  readonly saveRetryDelaysMs?: readonly number[];
  readonly forgetDraftFiles?: (
    scope: FirstMessageAttachmentDraftScope,
    localUris: readonly (string | null)[],
  ) => void | Promise<void>;
}): ThreadDraftStore {
  let drafts = new Map<string, ThreadDraft>();
  let pending = new Map<string, TaskStartRecord>();
  let loaded: Promise<void> | null = null;
  let version = 0;
  let nextKeyVersion = 0;
  let summaryVersion = 0;
  let editGen = 0;
  let durableGen = 0;
  let writing = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let debounceDeadline: number | undefined;
  const listeners = new Set<() => void>();
  const summaryListeners = new Set<() => void>();
  const keyListeners = new Map<string, Set<() => void>>();
  const keyVersions = new Map<string, number>();
  const summarySources = new Map<string, string>();
  const summaryCounts = new Map<string, number>();
  type Patch = {
    workspaceTarget?: ThreadDraft["workspaceTarget"];
    text?: string;
    quote?: ThreadDraft["quote"];
    places?: ThreadDraft["places"] | undefined;
  };
  type Edit = {
    readonly gen: number;
    readonly revision: string;
    readonly updatedAt: string;
    readonly userId: string;
    readonly patch: Patch;
  };
  // Latest edit per field, with its own generation so completing a write
  // removes only the fields it saved.
  type Fields = Partial<Record<keyof Patch, Edit>>;
  const overlays = new Map<string, Fields>();
  type Change = (
    nextDrafts: Map<string, ThreadDraft>,
    nextPending: Map<string, TaskStartRecord>,
  ) => void | false;
  type Transaction = {
    readonly gen: number;
    readonly edits: ReadonlyMap<string, Fields>;
    readonly change: Change;
    readonly committed?: (changed: Set<string>) => void;
    readonly waiter: PromiseWithResolvers<void>;
  };
  const transactions: Transaction[] = [];
  const waiters = new Set<{ targetGen: number; result: PromiseWithResolvers<void> }>();
  const flushWaiters = new Set<PromiseWithResolvers<void>>();
  const unsaved = new Set<string>();
  const retryDelays = options.saveRetryDelaysMs ?? [150, 600];
  const editOwners = new Map<string, string>();
  const unsavedDictation = new Map<string, string>();
  const dictationRecoveries = new Map<string, ThreadDraft>();

  const key = threadDraftKey;
  const dictationPrefix = (deploymentId: string, userId: string, threadId: string) =>
    key(deploymentId, userId, `${dictatedKeyPrefix}${threadId}:`);

  const recoverDictation = (
    into: Map<string, ThreadDraft>,
    prefix: string,
    userId: string,
    transcript: string,
  ): void => {
    const saved = [...drafts.keys(), ...into.keys()].some((key) => key.startsWith(prefix));
    const text = (saved ? "\n\n" : "") + transcript;
    const id = globalThis.crypto.randomUUID();
    for (let start = 0; start < text.length; start += maxDraftCharacters) {
      into.set(
        DraftKeySchema.parse(`${prefix}${id}:${start}`),
        DraftSchema.parse({
          text: text.slice(start, start + maxDraftCharacters),
          updatedAt: options.now().toISOString(),
          userId,
        }),
      );
    }
  };

  const applyEdits = (
    stored: ThreadDraft | undefined,
    edits: Fields,
    afterGen = 0,
  ): ThreadDraft | undefined => {
    let latest: Edit | undefined;
    const patch: Patch = {};
    for (const edit of Object.values(edits)) {
      if (edit.gen <= afterGen) continue;
      Object.assign(patch, edit.patch);
      if (latest === undefined || edit.gen > latest.gen) latest = edit;
    }
    if (latest === undefined) return stored;
    const base = stored?.userId === latest.userId ? stored : undefined;
    const fields = { ...draftFields(base), ...patch };
    if (draftEmpty(fields) && !fields.recoveredSendKeys?.length) return undefined;
    if (
      base &&
      sameWorkspaceTarget(fields.workspaceTarget, base.workspaceTarget) &&
      fields.text === base.text &&
      fields.quote === base.quote &&
      fields.places === base.places
    )
      return base;
    const sameIntent =
      base &&
      sameWorkspaceTarget(fields.workspaceTarget, base.workspaceTarget) &&
      fields.text === base.text &&
      fields.quote?.messageId === base.quote?.messageId &&
      (fields.places === base.places ||
        JSON.stringify(fields.places ?? []) === JSON.stringify(base.places ?? []));
    return {
      ...(fields.attachments ? { attachments: fields.attachments } : {}),
      ...(fields.workspaceTarget ? { workspaceTarget: fields.workspaceTarget } : {}),
      text: fields.text,
      updatedAt: latest.updatedAt,
      revision: sameIntent ? threadDraftRevision(base)! : latest.revision,
      ...(sameIntent && base.replyScope ? { replyScope: base.replyScope } : {}),
      ...(base?.recoveredSendKeys ? { recoveredSendKeys: base.recoveredSendKeys } : {}),
      ...(fields.quote ? { quote: fields.quote } : {}),
      userId: latest.userId,
      ...(fields.places?.length ? { places: fields.places } : {}),
    };
  };

  const visibleDraft = (entryKey: string) => {
    const base = drafts.get(entryKey);
    const edits = overlays.get(entryKey);
    return edits === undefined ? base : applyEdits(base, edits);
  };

  const readVisibleDraft = (deploymentId: string, userId: string, threadId: string) => {
    const draft = visibleDraft(key(deploymentId, userId, threadId));
    return draft?.userId === userId ? draft : null;
  };

  const draftOwnerKey = (entryKey: string): string => {
    const start = entryKey.indexOf(":", entryKey.indexOf(":") + 1) + 1;
    if (!entryKey.startsWith(dictatedKeyPrefix, start)) return entryKey;
    // Each recovery chunk ends with its recording id and text offset.
    const end = entryKey.lastIndexOf(":", entryKey.lastIndexOf(":") - 1);
    return end > start + dictatedKeyPrefix.length
      ? entryKey.slice(0, start) + entryKey.slice(start + dictatedKeyPrefix.length, end)
      : entryKey;
  };

  const summaryKey = (ownerKey: string, userId: string): string | undefined => {
    const delimiter = ownerKey.indexOf(":");
    const start = delimiter + userId.length + 2;
    if (delimiter < 0 || ownerKey.slice(delimiter + 1, start) !== `${userId}:`) return;
    if (
      ownerKey.startsWith(newTaskKeyPrefix, start) ||
      ownerKey.startsWith(dictatedKeyPrefix, start)
    )
      return;
    return ownerKey;
  };

  const pruneKeyVersion = (entryKey: string) => {
    if (
      !drafts.has(entryKey) &&
      !pending.has(entryKey) &&
      !overlays.has(entryKey) &&
      !summaryCounts.has(entryKey) &&
      !unsavedDictation.has(entryKey) &&
      !keyListeners.has(entryKey)
    )
      keyVersions.delete(entryKey);
  };

  const publish = (changed: Set<string>) => {
    const priorSummary = new Map<string, boolean>();
    const updateCount = (key: string, delta: number) => {
      const prior = summaryCounts.get(key) ?? 0;
      if (!priorSummary.has(key)) priorSummary.set(key, prior > 0);
      if (prior + delta === 0) summaryCounts.delete(key);
      else summaryCounts.set(key, prior + delta);
    };
    for (const entryKey of changed) {
      const ownerKey = draftOwnerKey(entryKey);
      changed.add(ownerKey);
      const draft = visibleDraft(entryKey);
      const before = summarySources.get(entryKey);
      const after =
        draft && draftHasContent(draft) ? summaryKey(ownerKey, draft.userId) : undefined;
      if (before !== after) {
        if (before !== undefined) updateCount(before, -1);
        if (after === undefined) summarySources.delete(entryKey);
        else {
          updateCount(after, 1);
          summarySources.set(entryKey, after);
        }
      }
      keyVersions.set(entryKey, ++nextKeyVersion);
    }
    for (const key of changed) pruneKeyVersion(key);
    version++;
    const summaryChanged = [...priorSummary].some(
      ([key, present]) => summaryCounts.has(key) !== present,
    );
    if (summaryChanged) summaryVersion++;
    const notify = (subscribed: ReadonlySet<() => void> | undefined) => {
      for (const listener of subscribed ?? []) {
        try {
          listener();
        } catch {
          // A subscriber cannot interrupt persistence or another notification.
        }
      }
    };
    for (const key of changed) notify(keyListeners.get(key));
    if (summaryChanged) notify(summaryListeners);
    notify(listeners);
  };

  const draftIntent = (fields: DraftFields) =>
    JSON.stringify([
      fields.text,
      fields.quote?.messageId,
      fields.places ?? [],
      (fields.attachments ?? []).map((item) => item.localUri ?? item.attachmentId),
      fields.recoveredSendKeys ?? [],
      fields.workspaceTarget,
    ]);

  /** Saves a draft's fields, or forgets the draft once nothing is left in it. */
  const putDraft = (
    nextDrafts: Map<string, ThreadDraft>,
    entryKey: string,
    userId: string,
    fields: DraftFields,
  ): void => {
    if (draftEmpty(fields) && !fields.recoveredSendKeys?.length) nextDrafts.delete(entryKey);
    else {
      const before = nextDrafts.get(entryKey);
      const same = before && draftIntent(draftFields(before)) === draftIntent(fields);
      const revision = same ? threadDraftRevision(before)! : globalThis.crypto.randomUUID();
      nextDrafts.set(
        DraftKeySchema.parse(entryKey),
        DraftSchema.parse({
          ...fields,
          revision,
          ...(same && before?.replyScope ? { replyScope: before.replyScope } : {}),
          updatedAt: options.now().toISOString(),
          userId,
        }),
      );
    }
  };

  const cancelDebounce = () => {
    if (debounce !== undefined) clearTimeout(debounce);
    debounce = undefined;
    debounceDeadline = undefined;
  };

  const awaitDurable = (targetGen: number): Promise<void> => {
    if (durableGen >= targetGen) return Promise.resolve();
    const result = Promise.withResolvers<void>();
    waiters.add({ targetGen, result });
    return result.promise;
  };

  const persist = async (
    nextDrafts: ReadonlyMap<string, ThreadDraft>,
    nextPending: ReadonlyMap<string, TaskStartRecord>,
  ) => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        drafts: Object.fromEntries(nextDrafts),
        pending: Object.fromEntries(nextPending),
        schemaVersion: 4,
      }),
    );
    if (bytes.byteLength > maxDraftFileBytes)
      throw new Error("Saved messages exceed this device’s storage limit.");
    await options.privateFiles.writeFileAtomic(options.filePath, bytes);
  };

  const collectChanges = <Value>(
    before: ReadonlyMap<string, Value>,
    after: ReadonlyMap<string, Value>,
    changed: Set<string>,
  ) => {
    for (const [key, value] of before) if (after.get(key) !== value) changed.add(key);
    for (const key of after.keys()) if (!before.has(key)) changed.add(key);
  };

  const settleOverlaysAndWaiters = (upToGen: number, changed: Set<string>) => {
    // Clear only the overlay fields included in this generation. Typing during
    // a claim or atomic write belongs to the next generation.
    for (const [key, edits] of overlays) {
      const remaining = Object.fromEntries(
        Object.entries(edits).filter(([, edit]) => edit.gen > upToGen),
      ) as Fields;
      if (Object.keys(remaining).length === 0) {
        overlays.delete(key);
        if (unsaved.delete(key)) changed.add(key);
        pruneKeyVersion(key);
      } else {
        overlays.set(key, remaining);
      }
    }
    if (changed.size > 0) publish(changed);
    for (const waiter of waiters) {
      if (waiter.targetGen > durableGen) continue;
      waiters.delete(waiter);
      waiter.result.resolve();
    }
  };

  const drain = async () => {
    let attempt = 0;
    while (durableGen < editGen) {
      const transaction = transactions[0];
      const targetGen = transaction?.gen ?? editGen;
      const nextDrafts = new Map(drafts);
      let hasEdits = dictationRecoveries.size > 0;
      for (const [key, recovery] of dictationRecoveries) nextDrafts.set(key, recovery);
      for (const [key, edits] of transaction?.edits ?? overlays) {
        const before = nextDrafts.get(key);
        const draft = applyEdits(before, edits, durableGen);
        if (draft !== before) hasEdits = true;
        if (draft === undefined) nextDrafts.delete(key);
        else nextDrafts.set(key, draft);
      }
      const nextPending = new Map(pending);
      let changedTransaction: void | false = undefined;
      if (transaction) {
        try {
          changedTransaction = transaction.change(nextDrafts, nextPending);
        } catch (error) {
          transactions.shift();
          transaction.waiter.reject(error);
          if (!hasEdits) {
            durableGen = Math.max(durableGen, targetGen);
            settleOverlaysAndWaiters(targetGen, new Set());
          }
          attempt = 0;
          continue;
        }
      }
      try {
        if (changedTransaction !== false || hasEdits) await persist(nextDrafts, nextPending);
      } catch (error) {
        const delay = retryDelays[attempt++];
        if (delay !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        for (const { waiter } of transactions.splice(0)) waiter.reject(error);
        for (const { result } of waiters) result.reject(error);
        waiters.clear();
        for (const waiter of flushWaiters) waiter.reject(error);
        flushWaiters.clear();
        const failed = new Set(overlays.keys());
        for (const key of failed) unsaved.add(key);
        writing = false;
        if (failed.size > 0) publish(failed);
        return;
      }

      const changed = new Set<string>();
      collectChanges(drafts, nextDrafts, changed);
      collectChanges(pending, nextPending, changed);
      drafts = nextDrafts;
      pending = nextPending;
      dictationRecoveries.clear();
      durableGen = targetGen;
      attempt = 0;
      if (transaction) {
        transactions.shift();
        if (changedTransaction !== false) transaction.committed?.(changed);
        transaction.waiter.resolve();
      }
      settleOverlaysAndWaiters(targetGen, changed);
    }
    writing = false;
    for (const waiter of flushWaiters) waiter.resolve();
    flushWaiters.clear();
  };

  const kick = () => {
    cancelDebounce();
    if (writing || durableGen >= editGen) return;
    writing = true;
    void Promise.resolve().then(drain);
  };

  // The snapshot marks which optimistic fields precede this transaction.
  // The maps of drafts and pending commands publish together, after persistence.
  const mutate = (change: Change, committed?: Transaction["committed"]): Promise<void> => {
    const waiter = Promise.withResolvers<void>();
    transactions.push({
      gen: ++editGen,
      edits: new Map(overlays),
      change,
      ...(committed ? { committed } : {}),
      waiter,
    });
    kick();
    return waiter.promise;
  };

  const saveEdit = (
    field: keyof Patch,
    entryKey: string,
    userId: string,
    patch: Patch,
    coalesce = false,
  ): Promise<void> => {
    DraftKeySchema.parse(entryKey);
    DraftUserSchema.parse(userId);
    const updatedAt = options.now().toISOString();
    const gen = ++editGen;
    const edit = {
      gen,
      patch,
      revision: globalThis.crypto.randomUUID(),
      updatedAt,
      userId,
    };
    overlays.set(entryKey, { ...overlays.get(entryKey), [field]: edit });
    const durable = awaitDurable(gen);
    if (!coalesce) kick();
    else if (!writing) {
      const now = Date.now();
      debounceDeadline ??= now + 1_000;
      if (debounce !== undefined) clearTimeout(debounce);
      debounce = setTimeout(kick, Math.min(250, debounceDeadline - now));
    }
    publish(new Set([entryKey]));
    return durable;
  };

  const store: ThreadDraftStore = {
    getVersion: () => version,
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getKeyVersion: (key) => keyVersions.get(key) ?? 0,
    subscribeKey(key, listener) {
      const subscribed = keyListeners.get(key) ?? new Set();
      keyListeners.set(key, subscribed);
      subscribed.add(listener);
      return () => {
        subscribed.delete(listener);
        if (subscribed.size === 0 && keyListeners.get(key) === subscribed) {
          keyListeners.delete(key);
          pruneKeyVersion(key);
        }
      };
    },
    getSummaryVersion: () => summaryVersion,
    subscribeSummary(listener) {
      summaryListeners.add(listener);
      return () => summaryListeners.delete(listener);
    },
    flush() {
      if (!writing && durableGen >= editGen) return Promise.resolve();
      const waiter = Promise.withResolvers<void>();
      flushWaiters.add(waiter);
      kick();
      return waiter.promise;
    },
    load(): Promise<void> {
      loaded ??= (async () => {
        const stored = await options.privateFiles.readFile(options.filePath, maxDraftFileBytes);
        if (stored === null) return;
        let decoded: unknown;
        try {
          decoded = JSON.parse(new TextDecoder().decode(stored));
        } catch {
          // An unreadable drafts file costs the drafts, never the app. The next
          // write replaces it.
          return;
        }
        const parsed = DraftFileSchema.safeParse(decoded);
        if (parsed.success) {
          drafts = new Map(Object.entries(parsed.data.drafts));
          pending = new Map(Object.entries(parsed.data.pending));
        } else {
          const steering = SteeringDraftFileSchema.safeParse(decoded);
          if (!steering.success) return;
          ({ drafts, pending } = withoutSteeringDecisions(steering.data));
        }
        const hydrated = new Set([...drafts.keys(), ...pending.keys()]);
        const obsolete = new Map<
          string,
          { scope: FirstMessageAttachmentDraftScope; localUris: (string | null)[] }
        >();
        for (const [entryKey, record] of [...drafts, ...pending]) {
          const match = /^([^:]+):([^:]+):new-task:(.+)$/u.exec(entryKey);
          if (!match || match[3] === homeDraftId) continue;
          const existing = obsolete.get(entryKey) ?? {
            scope: {
              kind: "new-task" as const,
              deploymentId: match[1]!,
              userId: match[2]!,
              draftId: match[3]!,
            },
            localUris: [],
          };
          if (record.userId === match[2])
            existing.localUris.push(
              ...("localUris" in record
                ? (record.localUris ?? [])
                : (record.attachments ?? []).map((item) =>
                    "localUri" in item ? item.localUri : null,
                  )),
            );
          obsolete.set(entryKey, existing);
        }
        if (obsolete.size) {
          await mutate((nextDrafts, nextPending) => {
            for (const entryKey of obsolete.keys()) {
              nextDrafts.delete(entryKey);
              nextPending.delete(entryKey);
            }
          });
          for (const { scope, localUris } of obsolete.values())
            await options.forgetDraftFiles?.(scope, localUris);
        }
        publish(hydrated);
        // Older files did not record the authenticated user. They therefore
        // cannot safely be shown or replayed after an account change on a
        // shared phone. The production app uses a new filename for this
        // identity-scoped format, leaving the old file untouched.
      })().catch((error: unknown) => {
        loaded = null;
        throw error;
      });
      return loaded;
    },

    legacyMessages: {
      load: async (scope) => {
        await store.load();
        return [...pending.entries()].flatMap(([entryKey, entry]) => {
          if (
            !entryKey.startsWith(`${scope.deploymentId}:${scope.viewerId}:`) ||
            entry.userId !== scope.viewerId ||
            entry.start ||
            entry.threadId.startsWith(newTaskKeyPrefix)
          )
            return [];
          const command = hostApi["commands.dispatch"].payload.parse({
            type: "thread.sendMessage",
            threadId: entry.threadId,
            idempotencyKey: entry.idempotencyKey,
            delivery: entry.delivery,
            content: [
              ...(entry.text ? [{ type: "text", text: entry.text }] : []),
              ...(entry.places ?? []),
              ...(entry.attachments ?? []),
            ],
            ...(entry.quotedMessageId ? { quotedMessageId: entry.quotedMessageId } : {}),
            ...(entry.compaction ? { compaction: entry.compaction } : {}),
          });
          if (command.type !== "thread.sendMessage") throw new Error("Invalid saved message.");
          return [
            { command, ...(entry.localUris ? { localAttachmentUris: entry.localUris } : {}) },
          ];
        });
      },
      remove: async (scope, id) => {
        const entry = [...pending.values()].find(
          (entry) => entry.userId === scope.viewerId && entry.idempotencyKey === id,
        );
        if (entry)
          await store.clearTaskStart(scope.deploymentId, scope.viewerId, entry.threadId, id);
      },
    },
    async restoreMessage(scope, entry, isCurrent) {
      let outcome: "restored" | "occupied" = "occupied";
      await mutate((nextDrafts) => {
        outcome = "occupied";
        if (isCurrent?.() === false) return;
        const entryKey = key(scope.deploymentId, scope.viewerId, entry.command.threadId);
        const held = nextDrafts.get(entryKey);
        if (held?.recoveredSendKeys?.includes(entry.localId)) {
          outcome = "restored";
          return;
        }
        const recoveredSendKeys = [...(held?.recoveredSendKeys ?? []), entry.localId].slice(-40);
        const revision = threadDraftRevision(held ?? null);
        if (
          held &&
          revision &&
          draftReplySendKey(scope, entry.command.threadId, revision) === entry.localId
        ) {
          putDraft(nextDrafts, entryKey, scope.viewerId, {
            ...draftFields(held),
            recoveredSendKeys,
          });
          outcome = "restored";
          return;
        }
        // The message goes above the words already there, with its files after
        // theirs and its places beside theirs; the draft's own quote stands,
        // else the message's.
        const parts = messageDraftParts(entry.command.content);
        const current = held && draftHasContent(held) ? held : undefined;
        const text = current?.text.trim() ? `${parts.body}\n\n${current.text}` : parts.body;
        const kept = current?.attachments ?? [];
        const attachments = [
          ...kept,
          ...parts.attachments
            .map((part, index) => ({
              attachmentId: part.artifactId,
              localUri: entry.localAttachmentUris?.[index] ?? null,
              mediaType: part.mediaType,
              name: part.name,
              sizeBytes: part.sizeBytes ?? 0,
              status: "ready" as const,
            }))
            .filter((part) => !kept.some((item) => item.attachmentId === part.attachmentId)),
        ];
        const places = parts.places.reduce<readonly PlaceContentPart[]>(
          withPlace,
          current?.places ?? [],
        );
        if (
          text.length > maxDraftCharacters ||
          attachments.length > maxDraftAttachments ||
          places.length > maxDraftPlaces
        )
          return;
        if (
          current?.quote &&
          entry.command.quotedMessageId &&
          current.quote.messageId !== entry.command.quotedMessageId
        )
          return;
        putDraft(nextDrafts, entryKey, scope.viewerId, {
          text,
          attachments,
          places: places.length > 0 ? [...places] : undefined,
          quote:
            current?.quote ??
            (entry.command.quotedMessageId
              ? {
                  messageId: entry.command.quotedMessageId,
                  attribution: "Quoted message",
                  excerpt: "",
                }
              : undefined),
          recoveredSendKeys,
        });
        outcome = "restored";
      });
      return outcome;
    },

    async claimTaskStart(deploymentId, userId, threadId, command, expectedRevision): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      DraftKeySchema.parse(entryKey);
      const pendingText = overlays.get(entryKey)?.text;
      let claimed = false;
      const entry = TaskStartRecordSchema.parse({
        compaction: command.compaction,
        attachments: command.attachments,
        places: command.places,
        createdAt: options.now().toISOString(),
        delivery: "queue",
        idempotencyKey: command.idempotencyKey,
        localUris: command.localUris,
        quotedMessageId: command.quotedMessageId,
        ownerScope: command.ownerScope,
        start: command.start,
        text: command.text,
        threadId: command.threadId,
        userId,
      });
      await mutate(
        (nextDrafts, nextPending) => {
          claimed = false;
          const previous = nextPending.get(entryKey);
          if (previous !== undefined) {
            if (
              previous.idempotencyKey !== entry.idempotencyKey ||
              JSON.stringify(previous.attachments ?? []) !==
                JSON.stringify(entry.attachments ?? []) ||
              JSON.stringify(previous.localUris ?? []) !== JSON.stringify(entry.localUris ?? []) ||
              JSON.stringify(previous.places ?? []) !== JSON.stringify(entry.places ?? []) ||
              previous.ownerScope !== entry.ownerScope ||
              previous.quotedMessageId !== entry.quotedMessageId ||
              previous.compaction !== entry.compaction ||
              JSON.stringify(previous.start ?? null) !== JSON.stringify(entry.start ?? null) ||
              previous.text !== entry.text ||
              previous.threadId !== entry.threadId ||
              previous.userId !== entry.userId
            ) {
              throw new Error("This thread already has a message awaiting acknowledgement.");
            }
            return;
          }
          if (nextPending.size >= maxTaskStartRecords) {
            throw new Error(
              "Too many messages are awaiting acknowledgement. Retry those messages first.",
            );
          }
          const draft = nextDrafts.get(entryKey);
          if (
            (expectedRevision !== undefined &&
              threadDraftRevision(draft ?? null) !== expectedRevision) ||
            (pendingText !== undefined && (draft?.text.trim() ?? "") !== entry.text)
          )
            throw changedTaskDraft();
          if (
            draft?.workspaceTarget &&
            (entry.ownerScope !== draft.workspaceTarget.scope ||
              entry.start?.environmentId !== draft.workspaceTarget.environmentId)
          )
            throw changedTaskDraft();
          nextPending.set(
            entryKey,
            draft?.workspaceTarget ? { ...entry, workspaceTarget: draft.workspaceTarget } : entry,
          );
          nextDrafts.delete(entryKey);
          claimed = true;
        },
        () => {
          if (claimed) editOwners.delete(entryKey);
        },
      );
    },

    async bindTaskStartLogin(deploymentId, userId, threadId, expectedIdempotencyKey, ownerScope) {
      let bound: TaskStartRecord | null = null;
      await mutate((_nextDrafts, nextPending) => {
        bound = null;
        const entryKey = key(deploymentId, userId, threadId);
        const current = nextPending.get(entryKey);
        if (
          current?.idempotencyKey !== expectedIdempotencyKey ||
          (current.ownerScope && current.ownerScope !== ownerScope)
        )
          return;
        bound = TaskStartRecordSchema.parse({ ...current, ownerScope });
        nextPending.set(entryKey, bound);
      });
      return bound;
    },

    async clearTaskStart(deploymentId, userId, threadId, expectedIdempotencyKey): Promise<boolean> {
      let cleared = false;
      await mutate((_nextDrafts, nextPending) => {
        cleared = false;
        const entryKey = key(deploymentId, userId, threadId);
        const current = nextPending.get(entryKey);
        if (
          current === undefined ||
          (expectedIdempotencyKey !== undefined &&
            current.idempotencyKey !== expectedIdempotencyKey)
        )
          return;
        nextPending.delete(entryKey);
        cleared = true;
      });
      return cleared;
    },

    async replayTaskStart(scope, threadId, id) {
      const entryKey = key(scope.deploymentId, scope.viewerId, threadId);
      let found = false;
      await mutate((_nextDrafts, nextPending) => {
        const current = nextPending.get(entryKey);
        found = false;
        if (current?.idempotencyKey !== id || current.ownerScope !== clientScopeKey(scope)) return;
        nextPending.set(entryKey, { ...current, replayed: true });
        found = true;
      });
      return found;
    },

    async restoreRefusedTaskStart(scope, threadId, id, isCurrent) {
      const entryKey = key(scope.deploymentId, scope.viewerId, threadId);
      let restored = false;
      await mutate((nextDrafts, nextPending) => {
        restored = false;
        const held = nextPending.get(entryKey);
        const current = nextDrafts.get(entryKey);
        if (
          !isCurrent() ||
          held?.idempotencyKey !== id ||
          held.ownerScope !== clientScopeKey(scope) ||
          held.startedThreadId ||
          held.replayed ||
          (current && draftHasContent(current))
        )
          return;
        putDraft(nextDrafts, entryKey, scope.viewerId, {
          text: held.text,
          workspaceTarget: held.workspaceTarget,
          places: held.places,
          quote: held.quotedMessageId
            ? { attribution: "Quoted message", excerpt: "", messageId: held.quotedMessageId }
            : undefined,
          attachments: held.attachments?.map((part, index) => ({
            attachmentId: part.artifactId,
            localUri: held.localUris?.[index] ?? null,
            mediaType: part.mediaType,
            name: part.name,
            sizeBytes: part.sizeBytes ?? 0,
            status: "ready",
          })),
        });
        nextPending.delete(entryKey);
        restored = true;
      });
      return restored;
    },

    async recordTaskStarted(
      deploymentId,
      userId,
      threadId,
      expectedIdempotencyKey,
      startedThreadId,
    ): Promise<void> {
      await mutate((_nextDrafts, nextPending) => {
        const entryKey = key(deploymentId, userId, threadId);
        const current = nextPending.get(entryKey);
        if (current?.idempotencyKey !== expectedIdempotencyKey) return;
        nextPending.set(entryKey, TaskStartRecordSchema.parse({ ...current, startedThreadId }));
      });
    },

    async discardDraft(deploymentId, userId, threadId): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      await mutate(
        (nextDrafts) => {
          nextDrafts.delete(entryKey);
        },
        () => {
          editOwners.delete(entryKey);
        },
      );
    },

    captureEdit(deploymentId, userId, threadId) {
      const entryKey = key(deploymentId, userId, threadId);
      const editId = editOwners.get(entryKey) ?? globalThis.crypto.randomUUID();
      editOwners.set(entryKey, editId);
      return { deploymentId, userId, threadId, editId };
    },

    async completeEdit({ deploymentId, userId, threadId, editId }, change) {
      const entryKey = key(deploymentId, userId, threadId);
      let saved = false;
      await mutate((nextDrafts) => {
        saved = false;
        if (editOwners.get(entryKey) !== editId) return false;
        const current = nextDrafts.get(entryKey);
        const patch = change(current ?? null);
        if (patch === null) return false;
        const limit =
          (patch.attachments?.length ?? 0) > maxDraftAttachments
            ? "draft-files-full"
            : (patch.text?.length ?? 0) > maxDraftCharacters
              ? "draft-text-full"
              : null;
        if (limit)
          throw new ClientOperationError("The combined draft exceeds its limit.", "blocked", {
            kind: "local",
            reason: limit,
            retryable: false,
          });
        putDraft(nextDrafts, entryKey, userId, { ...draftFields(current), ...patch });
        saved = true;
        return undefined;
      });
      return saved;
    },

    reserveEdit(deploymentId, userId, threadId) {
      const target = store.captureEdit(deploymentId, userId, threadId);
      return (change) => store.completeEdit(target, change);
    },

    async keepDictation(target, before, next, transcript) {
      const { deploymentId, userId, threadId, editId } = target;
      const entryKey = key(deploymentId, userId, threadId);
      const prefix = dictationPrefix(deploymentId, userId, threadId);
      let merged = false;
      const textEdit = overlays.get(entryKey)?.text;
      try {
        await mutate(
          (nextDrafts) => {
            merged = false;
            if (editOwners.get(entryKey) !== editId) return false;
            const current = nextDrafts.get(entryKey);
            const text = current?.text ?? "";
            const end = text.length;
            const combined =
              text === before
                ? next
                : insertDictationText(text, { start: end, end }, transcript).text;
            if (combined.length <= maxDraftCharacters) {
              putDraft(nextDrafts, entryKey, userId, { ...draftFields(current), text: combined });
              merged = true;
            } else recoverDictation(nextDrafts, prefix, userId, transcript);
            return undefined;
          },
          (changed) => {
            if (!merged) return;
            const latest = overlays.get(entryKey)?.text;
            if (latest && latest !== textEdit) {
              // A newer edit replaced the merged words. Save a recovery copy with it.
              recoverDictation(dictationRecoveries, prefix, userId, transcript);
              changed.add(entryKey);
              merged = false;
            }
          },
        );
        return merged;
      } catch {
        if (editOwners.get(entryKey) !== editId) return false;
        const held = unsavedDictation.get(entryKey);
        unsavedDictation.set(entryKey, held ? `${held}\n\n${transcript}` : transcript);
        publish(new Set([entryKey]));
        return false;
      }
    },

    readDictatedText(deploymentId, userId, threadId) {
      const prefix = dictationPrefix(deploymentId, userId, threadId);
      const saved = [...drafts, ...dictationRecoveries]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, draft]) => draft.text)
        .join("");
      const unsaved = unsavedDictation.get(key(deploymentId, userId, threadId));
      const text = [saved, unsaved].filter(Boolean).join("\n\n");
      return text ? { text, unsaved: unsaved !== undefined } : null;
    },

    async discardDictatedText(deploymentId, userId, threadId) {
      const entryKey = key(deploymentId, userId, threadId);
      const prefix = dictationPrefix(deploymentId, userId, threadId);
      const unsaved = unsavedDictation.get(entryKey);
      await mutate(
        (nextDrafts) => {
          for (const key of nextDrafts.keys()) if (key.startsWith(prefix)) nextDrafts.delete(key);
        },
        (changed) => {
          if (unsavedDictation.get(entryKey) === unsaved) {
            unsavedDictation.delete(entryKey);
            changed.add(entryKey);
          }
        },
      );
    },

    readDraft(deploymentId, userId, threadId): ThreadDraft | null {
      return readVisibleDraft(deploymentId, userId, threadId);
    },

    async readSavedDraft(deploymentId, userId, threadId) {
      return readVisibleDraft(deploymentId, userId, threadId);
    },

    bindReply(scope, threadId, revision) {
      const { deploymentId, viewerId } = scope;
      const entryKey = key(deploymentId, viewerId, threadId);
      const login = clientScopeKey(scope)!;
      return mutate((nextDrafts) => {
        const draft = nextDrafts.get(entryKey);
        if (!draft || threadDraftRevision(draft) !== revision) throw changedTaskDraft();
        assertDraftReplyLogin(draft.replyScope, login);
        nextDrafts.set(entryKey, DraftSchema.parse({ ...draft, revision, replyScope: login }));
      });
    },

    async consumeReply(deploymentId, userId, threadId, revision) {
      const entryKey = key(deploymentId, userId, threadId);
      let consumed = false;
      await mutate(
        (nextDrafts) => {
          consumed = false;
          if (threadDraftRevision(nextDrafts.get(entryKey) ?? null) !== revision) return false;
          nextDrafts.delete(entryKey);
          consumed = true;
          return undefined;
        },
        () => {
          editOwners.delete(entryKey);
        },
      );
      return consumed;
    },

    readDraftSummary(deploymentId, userId): DraftSummary {
      const scope = key(deploymentId, userId, "");
      const threadIds = new Set<string>();
      for (const entryKey of summaryCounts.keys()) {
        if (entryKey.startsWith(scope)) threadIds.add(entryKey.slice(scope.length));
      }
      return { threadIds };
    },

    readDraftUnsaved(deploymentId, userId, threadId): boolean {
      return unsaved.has(key(deploymentId, userId, threadId));
    },

    readTaskStart(deploymentId, userId, threadId): TaskStartRecord | null {
      const entry = pending.get(key(deploymentId, userId, threadId)) ?? null;
      // A record whose Thread does not match the one it is filed under is a
      // file another release or another device wrote; it is not this Thread's
      // message and must never be replayed into it.
      return entry !== null && entry.threadId === threadId && entry.userId === userId
        ? entry
        : null;
    },

    async writeDraft(deploymentId, userId, threadId, text, writeOptions): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      await saveEdit(
        "text",
        entryKey,
        userId,
        { text: text.slice(0, maxDraftCharacters) },
        writeOptions?.debounce === true,
      );
    },

    async writeDraftAttachments(
      deploymentId,
      userId,
      threadId,
      attachments,
      previous,
    ): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      const parsed = DraftAttachmentsSchema.parse(attachments);
      const baseline = previous === undefined ? null : DraftAttachmentsSchema.parse(previous);
      const attachmentKey = (item: DraftAttachment): string =>
        item.localUri ?? `host:${item.attachmentId ?? ""}`;
      await mutate((nextDrafts) => {
        const current = nextDrafts.get(entryKey);
        const nextAttachments = (() => {
          if (baseline === null) return parsed;
          const before = new Map(baseline.map((item) => [attachmentKey(item), item]));
          const after = new Map(parsed.map((item) => [attachmentKey(item), item]));
          const merged = new Map(
            (current?.attachments ?? []).map((item) => [attachmentKey(item), item]),
          );
          for (const itemKey of before.keys()) {
            if (!after.has(itemKey)) merged.delete(itemKey);
          }
          const order = [...merged.keys()];
          const proposed = [...after.keys()];
          for (const [index, itemKey] of proposed.entries()) {
            const item = after.get(itemKey)!;
            const old = before.get(itemKey);
            if (old === undefined && !merged.has(itemKey)) {
              // Another editor may have added files since this strip was read.
              // Insert relative to a file the caller can see and keep the other files in order.
              const preceding = proposed.slice(0, index).findLast((key) => merged.has(key));
              const following = proposed.slice(index + 1).find((key) => merged.has(key));
              const position =
                preceding !== undefined
                  ? order.indexOf(preceding) + 1
                  : following !== undefined
                    ? order.indexOf(following)
                    : order.length;
              order.splice(position, 0, itemKey);
              merged.set(itemKey, item);
            } else if (
              old !== undefined &&
              JSON.stringify(old) !== JSON.stringify(item) &&
              JSON.stringify(merged.get(itemKey)) === JSON.stringify(old)
            ) {
              merged.set(itemKey, item);
            }
          }
          return DraftAttachmentsSchema.parse(order.map((key) => merged.get(key)!));
        })();
        putDraft(nextDrafts, entryKey, userId, {
          ...draftFields(current),
          attachments: nextAttachments,
        });
      });
    },

    async writeDraftQuote(deploymentId, userId, threadId, quote): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      await saveEdit("quote", entryKey, userId, {
        quote: quote === null ? undefined : DraftQuoteSchema.parse(quote),
      });
    },

    async writeWorkspaceTarget(deploymentId, userId, threadId, target) {
      await saveEdit("workspaceTarget", key(deploymentId, userId, threadId), userId, {
        workspaceTarget: target && WorkspaceDraftTargetSchema.parse(target),
      });
    },

    async writeDraftPlaces(deploymentId, userId, threadId, places): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      await saveEdit("places", entryKey, userId, {
        places: places.length === 0 ? undefined : DraftPlacesSchema.parse(places),
      });
    },
  };
  return store;
}

/** What a draft holds, apart from whose it is and when it last changed. */
interface DraftFields {
  readonly workspaceTarget?: ThreadDraft["workspaceTarget"];
  readonly recoveredSendKeys?: readonly string[];
  readonly attachments: ThreadDraft["attachments"] | undefined;
  readonly places?: ThreadDraft["places"] | undefined;
  readonly quote?: ThreadDraft["quote"] | undefined;
  readonly text: string;
}

function draftFields(draft: ThreadDraft | undefined): DraftFields {
  return {
    workspaceTarget: draft?.workspaceTarget,
    ...(draft?.recoveredSendKeys ? { recoveredSendKeys: draft.recoveredSendKeys } : {}),
    attachments: draft?.attachments,
    places: draft?.places,
    quote: draft?.quote,
    text: draft?.text ?? "",
  };
}

function draftEmpty(fields: DraftFields): boolean {
  return (
    fields.text === "" &&
    (fields.attachments?.length ?? 0) === 0 &&
    fields.quote === undefined &&
    (fields.places?.length ?? 0) === 0
  );
}

/** Spaces alone are saved as typed, but they are nothing to come back to. */
export function draftHasContent(draft: ThreadDraft): boolean {
  return draft.text.trim() !== "" || !draftEmpty({ ...draftFields(draft), text: "" });
}
