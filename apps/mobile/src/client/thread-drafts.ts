import type { MessageOutboxOptions } from "@opensteer/client/host";
import {
  assertDraftLogin,
  changedTaskDraft,
  DraftPickSchema,
  draftSendKey,
  storedOutboxCommandSchema,
  matchesOutboxScope,
  messageAuthorName,
  samePick,
  messageDraftParts,
  messageStorageFingerprint,
  sameWorkspaceTarget,
  WorkspaceDraftTargetSchema,
  type DraftPick,
  type MessageOutboxScope,
  type StoredCommand,
  type StoredMessage,
} from "@opensteer/client/host";
import {
  clientScopeKey,
  ClientOperationError,
  type ClientScope,
} from "@opensteer/client/connections";
import type { PrivateFilesystem } from "@opensteer/client/connections";
import { withPlace } from "@opensteer/client/composer-shelf";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  CompactionSendChoiceSchema,
  ContentPartSchema,
  ModelSelectionSchema,
  PlaceContentPartSchema,
  TaskGroupIdSchema,
  ThreadAccessModeSchema,
  messageTextPartMaxLength,
  type BrowserPageContentPart,
  type MessageView,
  type PlaceContentPart,
} from "@opensteer/core";
import { homeDraftId, managerDraftId, newTaskDraftId } from "../home/home-draft.js";
import type {
  FirstMessageAttachmentDraftScope,
  LocalAttachmentDraftScope,
} from "../platform/attachment-draft-scope.js";
import { insertDictationText } from "@opensteer/client/dictation";
import { z } from "zod";

/**
 * What is being written on this phone: one draft per task, one for a new task and one for a
 * personal manager being set up. Sending leaves its revision here until the outbox records the
 * send, so a crash between the two sends once.
 * Deferred input belongs to the draft until discard or send cleanup. All live
 * editors share this store, and their callbacks cannot outlive the app process.
 */

/** What can be combined into one message. Direct edits can still need shortening. */
const maxDraftCharacters = messageTextPartMaxLength;
const maxDraftAttachments = 10;
/** The places one draft carries: every tab, app and phone a person would name in one message. */
export const maxDraftPlaces = 16;
// A hard file cap covers escaped text, keys and metadata, and is the only bound
// on how many drafts a phone keeps. Drafts and messages share it: a write past
// it is refused and the composer says so, rather than dropping an older draft.
const maxDraftFileBytes = 10 * 1_024 * 1_024;

// One UTF-16 code unit can take six bytes in JSON. Keep the space an entire
// message of escaped characters could need, including both quotes. This also
// leaves room to save ordinary pastes that need shortening before Send.
const maxDraftTextBytes = 6 * maxDraftCharacters + 2;
function oversizedPaste(text: string): boolean {
  return (
    text.length > maxDraftCharacters &&
    (text.length > maxDraftTextBytes ||
      new TextEncoder().encode(JSON.stringify(text)).byteLength > maxDraftTextBytes)
  );
}

const DraftAttachmentsSchema = z
  .array(
    z
      .strictObject({
        attachmentId: z.string().min(1).max(200).nullable(),
        expiresAt: z.number().int().nonnegative().nullable().optional(),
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
  // Disk reads are bounded by maxDraftFileBytes. In memory the draft can
  // still hold a larger paste as the person adds files or shortens it.
  text: z.string(),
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
/**
 * Exact durable proof of a message returned before rewinding the chat. Bound to
 * the span and parts written, so editing or removing any part invalidates it and
 * an unrelated substring elsewhere in held text can never stand in for it.
 */
const RewindReturnSchema = z.strictObject({
  messageId: z.string().min(1).max(200),
  textStart: z.number().int().nonnegative(),
  textEnd: z.number().int().nonnegative(),
  bodyHash: z.string().length(64),
  artifactHashes: z.array(z.string().length(64)).max(maxDraftAttachments),
  placeHashes: z.array(z.string().length(64)).max(maxDraftPlaces),
  quoteMessageId: z.string().min(1).max(200).optional(),
});
type RewindReturn = z.infer<typeof RewindReturnSchema>;
const DraftSchema = LegacyDraftSchema.extend({
  workspaceTarget: WorkspaceDraftTargetSchema.optional(),
  revision: z.string().optional(),
  replyScope: z.string().min(1).max(2048).optional(),
  recoveredSendKeys: z.array(z.string().max(255)).max(40).optional(),
  rewindReturns: z.array(RewindReturnSchema).max(40).optional(),
  page: LegacyBrowserPageSchema.optional(),
  places: DraftPlacesSchema.optional(),
  quote: DraftQuoteSchema.optional(),
  /** The AI picked for this message. Alone it is kept, but it is nothing written. */
  pick: DraftPickSchema.optional(),
  userId: DraftUserSchema,
}).transform(({ page, places, ...draft }) => carriedPlaces({ ...draft, legacy: page, places }));

/**
 * A message an earlier release had in flight here, before the outbox held every one. It moves
 * there (`legacyMessages`) with every field as it was sent, under its own key.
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
/** The Thread a first message was to start. */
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
type TaskStartRecord = z.output<typeof TaskStartRecordSchema>;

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
    /** The computer the message was written for, which its pick is for. */
    environmentId?: string,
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
  countDrafts?(scope: MessageOutboxScope): number | null;
  clearScope?(scope: MessageOutboxScope): Promise<void>;
  /** Forgets a draft's content. */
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
  isRestoring(deploymentId: string, userId: string, threadId: string): boolean;
  holdRestore(deploymentId: string, userId: string, threadId: string): (() => void) | null;
  /** Hold the quote for this Send. Release later choices to the next draft on completion or cancellation. */
  holdReplyQuote(deploymentId: string, userId: string, threadId: string): (() => void) | null;
  /** The draft revision a send can claim. The claim itself waits for durability. */
  readSavedDraft(
    deploymentId: string,
    userId: string,
    threadId: string,
  ): Promise<ThreadDraft | null>;
  /** The login that sends this revision, so another one never sends it again. */
  bindSend(scope: ClientScope, threadId: string, revision: string): Promise<void>;
  /** Clears the revision the outbox now holds. A pick made since it was `sent` is for the next one. */
  consume(
    deploymentId: string,
    userId: string,
    threadId: string,
    revision: string,
    sent: DraftPick | undefined,
  ): Promise<boolean>;
  /** Replaces the draft's pick while it still is `expected`. */
  writePick(
    deploymentId: string,
    userId: string,
    threadId: string,
    pick: DraftPick | undefined,
    expected: DraftPick | undefined,
  ): Promise<void>;
  readDraftSummary(deploymentId: string, userId: string): DraftSummary;
  /** True immediately for an oversized paste, or if writing the draft to disk failed. */
  readDraftUnsaved(deploymentId: string, userId: string, threadId: string): boolean;
  /** Accept the full input. A paste above the draft budget stays in memory with readDraftUnsaved set. */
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
  /**
   * Durably saves a selected input message into this task's draft and verifies
   * the complete saved contents on disk before any rewind request leaves the phone.
   */
  saveRewind(
    deploymentId: string,
    userId: string,
    threadId: string,
    source: Pick<MessageView, "id" | "content" | "quote">,
    options?: {
      readonly isQueued?: (revision: string) => boolean;
    },
  ): Promise<boolean>;
}

export function createThreadDraftStore(options: {
  readonly filePath: string;
  readonly now: () => Date;
  readonly privateFiles: PrivateFilesystem;
  /** Waits before each retry of a refused draft edit; tests pass shorter ones. */
  readonly saveRetryDelaysMs?: readonly number[];
  readonly forgetDraftFiles?: (
    scope: LocalAttachmentDraftScope,
    localUris: readonly (string | null)[],
  ) => void | Promise<void>;
  /** Where a private copy saved under this address is now: an app update can move the app's files. */
  readonly currentCopy?: (saved: string) => string;
}): ThreadDraftStore {
  let drafts = new Map<string, ThreadDraft>();
  // The last complete version on disk, including the files that go with its words.
  let savedDrafts = drafts;
  let pending = new Map<string, TaskStartRecord>();
  let loaded: Promise<void> | null = null;
  let ready = false;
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
    pick?: ThreadDraft["pick"] | undefined;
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
  type Fields = Partial<Record<keyof Patch, Edit>> & {
    consumed?: { gen: number; revision: string; sent: DraftPick | undefined };
  };
  const overlays = new Map<string, Fields>();
  // A quote picked after Send is visible immediately, but is not an edit of
  // the revision being saved, bound to the login and handed to the outbox.
  type QuoteHold = { next?: Edit; saved: PromiseWithResolvers<void> };
  const quoteHolds = new Map<string, QuoteHold>();
  // Home and Ask can show the same draft. Only a live Edit holds it: an outbox row
  // can still say "restoring" after a failed write, when Edit needs to work again.
  const restoring = new Set<string>();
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
    // A later quote can outlive the write that cleared the sent revision.
    // Retry the two together, including when other edits arrive before a flush.
    const { consumed, ...fieldsToApply } = edits;
    if (
      consumed &&
      consumed.gen > afterGen &&
      consumed.revision === threadDraftRevision(stored ?? null)
    ) {
      patch.pick = samePick(stored?.pick, consumed.sent) ? undefined : stored?.pick;
      stored = undefined;
    }
    for (const edit of Object.values(fieldsToApply)) {
      if (edit.gen <= afterGen) continue;
      Object.assign(patch, edit.patch);
      if (latest === undefined || edit.gen > latest.gen) latest = edit;
    }
    if (latest === undefined) return stored;
    const base = stored?.userId === latest.userId ? stored : undefined;
    const rawFields = { ...draftFields(base), ...patch };
    const rewindReturns = pruneRewindReturns(rawFields, base?.text);
    const fields: DraftFields = {
      ...rawFields,
      ...(rewindReturns ? { rewindReturns } : { rewindReturns: undefined }),
    };
    if (nothingKept(fields)) return undefined;
    if (
      base &&
      sameWorkspaceTarget(fields.workspaceTarget, base.workspaceTarget) &&
      fields.text === base.text &&
      fields.quote === base.quote &&
      fields.places === base.places &&
      fields.pick === base.pick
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
      ...(rewindReturns ? { rewindReturns: [...rewindReturns] } : {}),
      ...(fields.quote ? { quote: fields.quote } : {}),
      ...(fields.pick ? { pick: fields.pick } : {}),
      userId: latest.userId,
      ...(fields.places?.length ? { places: fields.places } : {}),
    };
  };

  const visibleDraft = (entryKey: string, includeNextQuote = true) => {
    const base = drafts.get(entryKey);
    const edits = overlays.get(entryKey);
    const draft = edits === undefined ? base : applyEdits(base, edits);
    const next = includeNextQuote && quoteHolds.get(entryKey)?.next;
    return next ? applyEdits(draft, { quote: next }) : draft;
  };

  const readVisibleDraft = (
    deploymentId: string,
    userId: string,
    threadId: string,
    includeNextQuote = true,
  ) => {
    const draft = visibleDraft(key(deploymentId, userId, threadId), includeNextQuote);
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
      !restoring.has(entryKey) &&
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

  const draftIntentWithoutText = (fields: DraftFields) =>
    JSON.stringify([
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
    const rewindReturns = pruneRewindReturns(fields);
    const { rewindReturns: _droppedReturns, ...restFields } = fields;
    const nextFields: DraftFields = {
      ...restFields,
      ...(rewindReturns ? { rewindReturns } : {}),
    };
    if (nothingKept(nextFields)) nextDrafts.delete(entryKey);
    else {
      const before = nextDrafts.get(entryKey);
      const same =
        before &&
        before.text === nextFields.text &&
        draftIntentWithoutText(draftFields(before)) === draftIntentWithoutText(nextFields);
      const revision = same ? threadDraftRevision(before)! : globalThis.crypto.randomUUID();
      nextDrafts.set(
        DraftKeySchema.parse(entryKey),
        DraftSchema.parse({
          ...restFields,
          ...(rewindReturns ? { rewindReturns: [...rewindReturns] } : {}),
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
    // Hold the entire oversized draft in memory. Every change, including
    // attachments, uses the live draft. Other tasks save beside the previous
    // complete version until the person shortens or discards these words.
    const snapshot = new Map(nextDrafts);
    let deferred = false;
    for (const [key, draft] of nextDrafts) {
      if (!oversizedPaste(draft.text)) continue;
      deferred = true;
      const saved = savedDrafts.get(key);
      if (saved) snapshot.set(key, saved);
      else snapshot.delete(key);
    }
    if (deferred) {
      const changes = new Set<string>();
      collectChanges(savedDrafts, snapshot, changes);
      collectChanges(pending, nextPending, changes);
      if (changes.size === 0) return;
    }
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        drafts: Object.fromEntries(snapshot),
        pending: Object.fromEntries(nextPending),
        schemaVersion: 4,
      }),
    );
    if (bytes.byteLength > maxDraftFileBytes)
      throw new Error("Saved messages exceed this device’s storage limit.");
    await options.privateFiles.writeFileAtomic(options.filePath, bytes);
    savedDrafts = snapshot;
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
    const edit = {
      gen: editGen + 1,
      patch,
      revision: globalThis.crypto.randomUUID(),
      updatedAt,
      userId,
    };
    const hold = field === "quote" && quoteHolds.get(entryKey);
    if (hold) {
      hold.next = edit;
      publish(new Set([entryKey]));
      return hold.saved.promise;
    }
    const gen = ++editGen;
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

  // A cancelled Send applies the last choice to the unsent draft. A discard
  // includes it in the edits preceding the discard, even during a disk write.
  const releaseQuote = (entryKey: string) => {
    const hold = quoteHolds.get(entryKey);
    if (!hold) return;
    quoteHolds.delete(entryKey);
    const next = hold.next;
    if (next) hold.saved.resolve(saveEdit("quote", entryKey, next.userId, next.patch));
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
        const { currentCopy } = options;
        if (currentCopy !== undefined) {
          const moved = (uri: string | null) => (uri === null ? null : currentCopy(uri));
          for (const [entryKey, { attachments, ...draft }] of drafts)
            if (attachments !== undefined)
              drafts.set(entryKey, {
                ...draft,
                attachments: attachments.map((item) => ({
                  ...item,
                  localUri: moved(item.localUri),
                })),
              });
          for (const [entryKey, { localUris, ...message }] of pending)
            if (localUris !== undefined)
              pending.set(entryKey, { ...message, localUris: localUris.map(moved) });
        }
        savedDrafts = drafts;
        const hydrated = new Set([...drafts.keys(), ...pending.keys()]);
        const obsolete = new Map<
          string,
          { scope: FirstMessageAttachmentDraftScope; localUris: (string | null)[] }
        >();
        for (const [entryKey, record] of [...drafts, ...pending]) {
          const match = /^([^:]+):([^:]+):new-task:(.+)$/u.exec(entryKey);
          if (!match || match[3] === homeDraftId || match[3] === managerDraftId) continue;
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
      })().then(
        () => {
          ready = true;
        },
        (error: unknown) => {
          loaded = null;
          throw error;
        },
      );
      return loaded;
    },

    countDrafts(scope) {
      if (!ready) return null;
      const owners = new Set<string>();
      for (const k of new Set([
        ...drafts.keys(),
        ...overlays.keys(),
        ...dictationRecoveries.keys(),
        ...unsavedDictation.keys(),
      ])) {
        if (!entryMatchesScope(k, scope)) continue;
        const draft = visibleDraft(k);
        if (
          (draft && draftHasContent(draft)) ||
          dictationRecoveries.has(k) ||
          unsavedDictation.has(k)
        )
          owners.add(draftOwnerKey(k));
      }
      return owners.size;
    },

    async clearScope(scope) {
      await store.load().catch(() => {
        /* Continue clearing in-memory entries if disk read fails. */
      });
      for (const entryKey of quoteHolds.keys())
        if (entryMatchesScope(entryKey, scope)) releaseQuote(entryKey);
      const files: { scope: LocalAttachmentDraftScope; localUris: string[] }[] = [];
      const changed = new Set<string>();
      const drop = (map: { keys(): IterableIterator<string>; delete(key: string): boolean }) => {
        for (const k of map.keys())
          if (entryMatchesScope(k, scope)) {
            map.delete(k);
            changed.add(k);
          }
      };
      const collect = (k: string, userId: string, uris: readonly (string | null)[]) => {
        const localUris = uris.filter((uri): uri is string => uri !== null);
        const fileScope = localUris.length ? draftFilesScope(k, userId) : null;
        if (fileScope) files.push({ scope: fileScope, localUris });
      };
      if (ready) {
        await mutate(
          (nextDrafts) => {
            files.length = 0;
            let removed = false;
            for (const [k, d] of nextDrafts)
              if (entryMatchesScope(k, scope)) {
                collect(
                  k,
                  d.userId,
                  (d.attachments ?? []).map((a) => a.localUri),
                );
                nextDrafts.delete(k);
                changed.add(k);
                removed = true;
              }
            return removed ? undefined : false;
          },
          (published) => {
            for (const k of changed) published.add(k);
          },
        );
      } else {
        drop(drafts);
        drop(overlays);
      }
      const before = changed.size;
      drop(editOwners);
      drop(unsavedDictation);
      drop(dictationRecoveries);
      drop(unsaved);
      if (changed.size > before || (!ready && changed.size > 0)) publish(changed);
      for (const { scope: fileScope, localUris } of files)
        await Promise.resolve(options.forgetDraftFiles?.(fileScope, localUris)).catch(() => {
          /* Continue removing remaining files. */
        });
    },

    legacyMessages: {
      load: async (scope) => {
        await store.load();
        return [...pending.entries()].flatMap(([entryKey, entry]) => {
          if (
            !entryKey.startsWith(`${scope.deploymentId}:${scope.viewerId}:`) ||
            entry.userId !== scope.viewerId ||
            (entry.ownerScope !== undefined && entry.ownerScope !== clientScopeKey(scope))
          )
            return [];
          const { start, startedThreadId } = entry;
          const task = startedThreadId === undefined && start !== undefined;
          const command = storedOutboxCommandSchema.parse({
            ...(task
              ? {
                  type: "thread.start",
                  environmentId: start.environmentId,
                  execution: {
                    accessMode: start.accessMode,
                    harnessInstanceId: start.harnessInstanceId,
                    modelSelection: start.modelSelection,
                  },
                  ...(start.folder ? { folder: start.folder } : {}),
                  ...(start.groupId ? { groupId: start.groupId } : {}),
                }
              : {
                  type: "thread.sendMessage",
                  threadId: startedThreadId ?? entry.threadId,
                  delivery: entry.delivery,
                }),
            idempotencyKey: entry.idempotencyKey,
            content: [
              ...(entry.text ? [{ type: "text", text: entry.text }] : []),
              ...(entry.places ?? []),
              ...(entry.attachments ?? []),
            ],
            ...(entry.quotedMessageId && !task ? { quotedMessageId: entry.quotedMessageId } : {}),
            ...(entry.compaction && !task ? { compaction: entry.compaction } : {}),
          });
          return [
            { command, ...(entry.localUris ? { localAttachmentUris: entry.localUris } : {}) },
          ];
        });
      },
      remove: async (scope, id) => {
        await mutate((_nextDrafts, nextPending) => {
          for (const [entryKey, entry] of nextPending)
            if (entry.userId === scope.viewerId && entry.idempotencyKey === id)
              nextPending.delete(entryKey);
        });
      },
    },
    async restoreMessage(scope, entry, isCurrent, environmentId) {
      let outcome: "restored" | "occupied" = "occupied";
      await mutate((nextDrafts) => {
        outcome = "occupied";
        if (isCurrent?.() === false) return;
        const { command } = entry;
        const start = command.type === "thread.start";
        const target = start ? newTaskDraftKey(newTaskDraftId(command.chat)) : command.threadId;
        const quotedMessageId = start ? undefined : command.quotedMessageId;
        const entryKey = key(scope.deploymentId, scope.viewerId, target);
        const held = nextDrafts.get(entryKey);
        if (held?.recoveredSendKeys?.includes(entry.localId)) {
          outcome = "restored";
          return;
        }
        if (held && oversizedPaste(held.text)) return;
        const recoveredSendKeys = [...(held?.recoveredSendKeys ?? []), entry.localId].slice(-40);
        const revision = threadDraftRevision(held ?? null);
        if (held && revision && draftSendKey(scope, target, revision) === entry.localId) {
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
        const parts = messageDraftParts(command.content);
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
              // The Home may have refused it because it no longer has them: it keeps a file sent
              // with nothing for a day. Each is checked again, and goes up again if it has gone.
              status: entry.rejection ? ("staged" as const) : ("ready" as const),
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
        if (current?.quote && quotedMessageId && current.quote.messageId !== quotedMessageId)
          return;
        const pick = held?.pick ?? sentPick(command, environmentId);
        const textShift = current?.text.trim() ? parts.body.length + 2 : 0;
        const rewindReturns = current?.rewindReturns?.map((item) =>
          item.textStart === item.textEnd
            ? item
            : {
                ...item,
                textStart: item.textStart + textShift,
                textEnd: item.textEnd + textShift,
              },
        );
        putDraft(nextDrafts, entryKey, scope.viewerId, {
          text,
          attachments,
          places: places.length > 0 ? [...places] : undefined,
          quote:
            current?.quote ??
            (quotedMessageId
              ? {
                  messageId: quotedMessageId,
                  attribution: "Quoted message",
                  excerpt: "",
                }
              : undefined),
          recoveredSendKeys,
          ...(rewindReturns?.length ? { rewindReturns } : {}),
          pick: !start && command.freshContext ? { ...pick, freshContext: true } : pick,
          workspaceTarget: held?.workspaceTarget,
        });
        outcome = "restored";
      });
      return outcome;
    },

    async discardDraft(deploymentId, userId, threadId): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      releaseQuote(entryKey);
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
            : patch.text !== undefined &&
                (patch.text.length > maxDraftCharacters ||
                  (current && oversizedPaste(current.text)))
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

    isRestoring: (deploymentId, userId, threadId) =>
      restoring.has(key(deploymentId, userId, threadId)),
    holdRestore(deploymentId, userId, threadId) {
      const entryKey = key(deploymentId, userId, threadId);
      if (restoring.has(entryKey)) return null;
      restoring.add(entryKey);
      publish(new Set([entryKey]));
      return () => {
        restoring.delete(entryKey);
        publish(new Set([entryKey]));
      };
    },
    holdReplyQuote(deploymentId, userId, threadId) {
      const entryKey = key(deploymentId, userId, threadId);
      if (quoteHolds.has(entryKey)) return null;
      const hold: QuoteHold = { saved: Promise.withResolvers<void>() };
      quoteHolds.set(entryKey, hold);
      return () => {
        if (quoteHolds.get(entryKey) === hold) releaseQuote(entryKey);
      };
    },

    async readSavedDraft(deploymentId, userId, threadId) {
      return readVisibleDraft(deploymentId, userId, threadId, false);
    },

    bindSend(scope, threadId, revision) {
      const { deploymentId, viewerId } = scope;
      const entryKey = key(deploymentId, viewerId, threadId);
      const login = clientScopeKey(scope)!;
      return mutate((nextDrafts) => {
        const draft = nextDrafts.get(entryKey);
        if (!draft || threadDraftRevision(draft) !== revision || oversizedPaste(draft.text))
          throw changedTaskDraft();
        assertDraftLogin(draft.replyScope, login);
        nextDrafts.set(entryKey, DraftSchema.parse({ ...draft, revision, replyScope: login }));
      });
    },

    async consume(deploymentId, userId, threadId, revision, sent) {
      const entryKey = key(deploymentId, userId, threadId);
      const hold = quoteHolds.get(entryKey);
      let nextQuote: Edit | undefined;
      let consumed = false;
      await mutate(
        (nextDrafts) => {
          consumed = false;
          const held = nextDrafts.get(entryKey);
          if (threadDraftRevision(held ?? null) !== revision) return false;
          const later = samePick(held?.pick, sent) ? undefined : held?.pick;
          // Leave the next quote in the same write that clears the sent words.
          nextQuote = hold?.next;
          putDraft(nextDrafts, entryKey, userId, {
            attachments: undefined,
            pick: later,
            quote: nextQuote?.patch.quote,
            text: "",
          });
          consumed = true;
          return undefined;
        },
        () => {
          editOwners.delete(entryKey);
          if (hold && hold.next === nextQuote && quoteHolds.get(entryKey) === hold) {
            quoteHolds.delete(entryKey);
            hold.saved.resolve();
          }
        },
      ).catch(async (error: unknown) => {
        if (
          !hold?.next ||
          quoteHolds.get(entryKey) !== hold ||
          threadDraftRevision(visibleDraft(entryKey, false) ?? null) !== revision
        )
          throw error;
        // The outbox owns these words. Releasing the quote alone would give
        // them a fresh send key. Keep the clear with the pending edit instead.
        overlays.set(entryKey, {
          ...overlays.get(entryKey),
          consumed: { gen: editGen + 1, revision, sent },
        });
        releaseQuote(entryKey);
        await hold.saved.promise;
        editOwners.delete(entryKey);
        consumed = true;
      });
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
      const entryKey = key(deploymentId, userId, threadId);
      const text = overlays.get(entryKey)?.text?.patch.text ?? drafts.get(entryKey)?.text;
      return unsaved.has(entryKey) || (text !== undefined && oversizedPaste(text));
    },

    writePick(deploymentId, userId, threadId, pick, expected) {
      const held = readVisibleDraft(deploymentId, userId, threadId)?.pick;
      if (!samePick(held, expected)) return Promise.resolve();
      return saveEdit("pick", key(deploymentId, userId, threadId), userId, {
        pick: pick && DraftPickSchema.parse(pick),
      });
    },

    async writeDraft(deploymentId, userId, threadId, text, writeOptions): Promise<void> {
      const entryKey = key(deploymentId, userId, threadId);
      await saveEdit("text", entryKey, userId, { text }, writeOptions?.debounce === true);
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

    async saveRewind(deploymentId, userId, threadId, source, rewindOptions): Promise<boolean> {
      try {
        await store.load();
      } catch {
        return false;
      }
      if (!ready) return false;
      const parsed = parseRewindSource(source);
      if (parsed === null) return false;
      const entryKey = key(deploymentId, userId, threadId);
      if (
        unsaved.has(entryKey) ||
        unsavedDictation.has(entryKey) ||
        quoteHolds.has(entryKey) ||
        pending.has(entryKey)
      ) {
        return false;
      }
      let accepted = false;
      try {
        await mutate((nextDrafts, nextPending) => {
          accepted = false;
          if (
            unsaved.has(entryKey) ||
            unsavedDictation.has(entryKey) ||
            quoteHolds.has(entryKey) ||
            nextPending.has(entryKey)
          ) {
            return false;
          }
          const held = nextDrafts.get(entryKey);
          if (held && held.userId !== userId) return false;
          if (held?.replyScope !== undefined) return false;
          const heldRevision = threadDraftRevision(held ?? null);
          if (heldRevision !== null && rewindOptions?.isQueued?.(heldRevision)) return false;
          if (held?.rewindReturns?.some((entry) => matchesRewindSource(held, entry, parsed))) {
            accepted = true;
            return false;
          }
          if (held?.quote && parsed.quote && held.quote.messageId !== parsed.quote.messageId) {
            return false;
          }
          const heldText = held?.text ?? "";
          const text =
            heldText && parsed.body ? `${heldText}\n\n${parsed.body}` : heldText || parsed.body;
          if (text.length > maxDraftCharacters) return false;
          const textStart = parsed.body ? (heldText ? heldText.length + 2 : 0) : heldText.length;
          const textEnd = textStart + parsed.body.length;

          const heldAttachments = held?.attachments ?? [];
          const addedAttachments: DraftAttachment[] = [];
          for (const { attachment: part, hasExplicitSize } of parsed.attachments) {
            const existing =
              heldAttachments.find((item) => item.attachmentId === part.attachmentId) ??
              addedAttachments.find((item) => item.attachmentId === part.attachmentId);
            if (existing) {
              if (
                existing.mediaType !== part.mediaType ||
                existing.name !== part.name ||
                (hasExplicitSize && existing.sizeBytes !== part.sizeBytes)
              ) {
                return false;
              }
            } else {
              addedAttachments.push(part);
            }
          }
          const attachments = [...addedAttachments, ...heldAttachments];
          if (attachments.length > maxDraftAttachments) return false;

          const combinedPlaces = parsed.places.reduce<readonly PlaceContentPart[]>(
            withPlace,
            held?.places ?? [],
          );
          if (combinedPlaces.length > maxDraftPlaces) return false;
          const combinedPlaceHashes = new Set(combinedPlaces.map(placeHash));
          const requiredPlaces = [...(held?.places ?? []), ...parsed.places];
          if (!requiredPlaces.every((part) => combinedPlaceHashes.has(placeHash(part)))) {
            return false;
          }

          const newReturn = RewindReturnSchema.parse({
            messageId: parsed.messageId,
            textStart,
            textEnd,
            bodyHash: parsed.bodyHash,
            artifactHashes: parsed.artifactHashes,
            placeHashes: parsed.placeHashes,
            ...(parsed.quote ? { quoteMessageId: parsed.quote.messageId } : {}),
          });
          const rewindReturns = [
            ...(held?.rewindReturns ?? []).filter((entry) => entry.messageId !== parsed.messageId),
            newReturn,
          ].slice(-40);

          putDraft(nextDrafts, entryKey, userId, {
            ...draftFields(held),
            text,
            attachments: attachments.length > 0 ? attachments : undefined,
            places: combinedPlaces.length > 0 ? [...combinedPlaces] : undefined,
            quote: held?.quote ?? parsed.quote,
            rewindReturns,
          });
          const written = nextDrafts.get(entryKey);
          if (
            !written ||
            !draftHasContent(written) ||
            !written.rewindReturns?.some((entry) => matchesRewindSource(written, entry, parsed))
          ) {
            throw new Error("Rewind draft could not be verified.");
          }
          accepted = true;
          return undefined;
        });
      } catch {
        return false;
      }
      if (!accepted) return false;

      // Drain any edits or transactions already queued so readback inspects the settled file.
      try {
        await store.flush();
      } catch {
        return false;
      }

      const stateStillValid = () => {
        if (
          unsaved.has(entryKey) ||
          unsavedDictation.has(entryKey) ||
          quoteHolds.has(entryKey) ||
          pending.has(entryKey)
        ) {
          return false;
        }
        const durable = drafts.get(entryKey);
        const visible = visibleDraft(entryKey);
        for (const candidate of [durable, visible]) {
          if (!candidate || candidate.userId !== userId || candidate.replyScope !== undefined) {
            return false;
          }
          const revision = threadDraftRevision(candidate);
          if (revision !== null && rewindOptions?.isQueued?.(revision)) return false;
          if (
            !candidate.rewindReturns?.some((entry) => matchesRewindSource(candidate, entry, parsed))
          ) {
            return false;
          }
        }
        return true;
      };
      if (!stateStillValid()) return false;

      // Read back the persisted draft file directly and verify the complete contents on disk.
      try {
        const stored = await options.privateFiles.readFile(options.filePath, maxDraftFileBytes);
        if (stored === null) return false;
        const decoded: unknown = JSON.parse(new TextDecoder().decode(stored));
        const file = DraftFileSchema.safeParse(decoded);
        if (!file.success) return false;
        if (entryKey in file.data.pending) return false;
        const diskDraft = file.data.drafts[entryKey];
        if (!diskDraft || diskDraft.userId !== userId || diskDraft.replyScope !== undefined) {
          return false;
        }
        const diskRevision = threadDraftRevision(diskDraft);
        if (diskRevision !== null && rewindOptions?.isQueued?.(diskRevision)) return false;
        if (
          !diskDraft.rewindReturns?.some((entry) => matchesRewindSource(diskDraft, entry, parsed))
        ) {
          return false;
        }
      } catch {
        return false;
      }

      return stateStillValid();
    },
  };
  return store;
}

/** What a draft holds, apart from whose it is and when it last changed. */
interface DraftFields {
  readonly workspaceTarget?: ThreadDraft["workspaceTarget"];
  readonly recoveredSendKeys?: readonly string[];
  readonly rewindReturns?: readonly RewindReturn[] | undefined;
  readonly attachments: ThreadDraft["attachments"] | undefined;
  readonly places?: ThreadDraft["places"] | undefined;
  readonly quote?: ThreadDraft["quote"] | undefined;
  readonly pick?: ThreadDraft["pick"] | undefined;
  readonly text: string;
}

function draftFields(draft: ThreadDraft | undefined): DraftFields {
  return {
    workspaceTarget: draft?.workspaceTarget,
    ...(draft?.recoveredSendKeys ? { recoveredSendKeys: draft.recoveredSendKeys } : {}),
    ...(draft?.rewindReturns?.length ? { rewindReturns: draft.rewindReturns } : {}),
    attachments: draft?.attachments,
    places: draft?.places,
    quote: draft?.quote,
    pick: draft?.pick,
    text: draft?.text ?? "",
  };
}

interface ParsedRewindSource {
  readonly messageId: string;
  readonly body: string;
  readonly bodyHash: string;
  readonly attachments: readonly {
    readonly attachment: DraftAttachment;
    readonly hasExplicitSize: boolean;
  }[];
  readonly artifactHashes: readonly string[];
  readonly places: readonly PlaceContentPart[];
  readonly placeHashes: readonly string[];
  readonly quote: ThreadDraftQuote | undefined;
}

const emptyBodyHash = messageStorageFingerprint("");

function placeHash(place: PlaceContentPart): string {
  return messageStorageFingerprint(canonicalJson(PlaceContentPartSchema.parse(place)));
}

function attachmentHash(item: {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly name: string;
  readonly sizeBytes?: number | undefined;
}): string {
  return messageStorageFingerprint(
    JSON.stringify(
      item.sizeBytes === undefined
        ? [item.attachmentId, item.mediaType, item.name]
        : [item.attachmentId, item.mediaType, item.name, item.sizeBytes],
    ),
  );
}

function parseRewindSource(
  source: Pick<MessageView, "id" | "content" | "quote">,
): ParsedRewindSource | null {
  try {
    const { body, attachments: artifactParts, places } = messageDraftParts(source.content);
    const parsedAttachments = DraftAttachmentsSchema.parse(
      artifactParts.map((part) => ({
        attachmentId: part.artifactId,
        localUri: null,
        mediaType: part.mediaType,
        name: part.name,
        sizeBytes: part.sizeBytes ?? 0,
        status: "staged" as const,
      })),
    );
    const attachments = parsedAttachments.map((attachment, index) => ({
      attachment,
      hasExplicitSize: artifactParts[index]!.sizeBytes !== undefined,
    }));
    const validatedPlaces = DraftPlacesSchema.parse(places);
    const quote = source.quote
      ? DraftQuoteSchema.parse({
          attribution: messageAuthorName(source.quote.author).slice(0, 200) || "Quoted message",
          excerpt: source.quote.excerpt.slice(0, 400),
          messageId: source.quote.messageId,
        })
      : undefined;
    if (
      body.trim() === "" &&
      attachments.length === 0 &&
      validatedPlaces.length === 0 &&
      quote === undefined
    ) {
      return null;
    }
    return {
      messageId: source.id,
      body,
      bodyHash: messageStorageFingerprint(body),
      attachments,
      artifactHashes: attachments.map(({ attachment, hasExplicitSize }) =>
        attachmentHash({
          attachmentId: attachment.attachmentId!,
          mediaType: attachment.mediaType,
          name: attachment.name,
          ...(hasExplicitSize ? { sizeBytes: attachment.sizeBytes } : {}),
        }),
      ),
      places: validatedPlaces,
      placeHashes: validatedPlaces.map(placeHash),
      quote,
    };
  } catch {
    return null;
  }
}

function hasExactTextSpan(text: string, start: number, end: number, bodyHash: string): boolean {
  if (start === end) return bodyHash === emptyBodyHash;
  if (start > end || end > text.length) return false;
  const leftOk = start === 0 || text.slice(start - 2, start) === "\n\n";
  const rightOk = end === text.length || text.slice(end, end + 2) === "\n\n";
  return leftOk && rightOk && messageStorageFingerprint(text.slice(start, end)) === bodyHash;
}

function rewindReturnIntact(
  fields: Pick<DraftFields, "text" | "attachments" | "places" | "quote">,
  entry: RewindReturn,
): boolean {
  if (!hasExactTextSpan(fields.text, entry.textStart, entry.textEnd, entry.bodyHash)) return false;
  if (entry.artifactHashes.length > 0) {
    const held = new Set(
      (fields.attachments ?? []).flatMap((item) =>
        item.attachmentId === null
          ? []
          : [
              attachmentHash({
                attachmentId: item.attachmentId,
                mediaType: item.mediaType,
                name: item.name,
                sizeBytes: item.sizeBytes,
              }),
              attachmentHash({
                attachmentId: item.attachmentId,
                mediaType: item.mediaType,
                name: item.name,
              }),
            ],
      ),
    );
    if (!entry.artifactHashes.every((hash) => held.has(hash))) return false;
  }
  if (entry.placeHashes.length > 0) {
    const held = new Set((fields.places ?? []).map(placeHash));
    if (!entry.placeHashes.every((hash) => held.has(hash))) return false;
  }
  if (entry.quoteMessageId !== undefined && fields.quote?.messageId !== entry.quoteMessageId) {
    return false;
  }
  return true;
}

function pruneRewindReturns(
  fields: DraftFields,
  previousText = fields.text,
): readonly RewindReturn[] | undefined {
  const current = fields.rewindReturns;
  if (!current?.length) return undefined;
  const shift = fields.text.length - previousText.length;
  const kept: RewindReturn[] = [];
  for (const entry of current) {
    let candidate = entry;
    if (shift !== 0 && entry.textStart !== entry.textEnd) {
      const textStart = entry.textStart + shift;
      const textEnd = entry.textEnd + shift;
      // Only move an intact suffix. Prefer the unchanged prefix when removing
      // one of two identical paragraphs, and never reuse a surviving return.
      const earlierEnd = Math.min(entry.textEnd, textEnd);
      if (
        textStart >= 0 &&
        fields.text.endsWith(previousText.slice(entry.textStart)) &&
        !previousText.startsWith(fields.text.slice(0, earlierEnd)) &&
        !kept.some((prior) => prior.textStart === textStart && prior.textEnd === textEnd)
      ) {
        candidate = { ...entry, textStart, textEnd };
      }
    }
    if (rewindReturnIntact(fields, candidate)) kept.push(candidate);
  }
  return kept.length > 0 ? kept : undefined;
}

function matchesRewindSource(
  draft: ThreadDraft,
  entry: RewindReturn,
  parsed: ParsedRewindSource,
): boolean {
  return (
    entry.messageId === parsed.messageId &&
    entry.bodyHash === parsed.bodyHash &&
    entry.quoteMessageId === parsed.quote?.messageId &&
    entry.artifactHashes.length === parsed.artifactHashes.length &&
    entry.artifactHashes.every((hash, index) => hash === parsed.artifactHashes[index]) &&
    entry.placeHashes.length === parsed.placeHashes.length &&
    entry.placeHashes.every((hash, index) => hash === parsed.placeHashes[index]) &&
    (parsed.body === "" || draft.text.slice(entry.textStart, entry.textEnd) === parsed.body) &&
    rewindReturnIntact(draftFields(draft), entry)
  );
}

function nothingKept(fields: DraftFields): boolean {
  return draftEmpty(fields) && !fields.recoveredSendKeys?.length && !fields.pick;
}

/** The pick a message carried, as a draft holds it. */
function sentPick(command: StoredCommand, environmentId: string | undefined) {
  if (!command.execution || !environmentId) return undefined;
  const { accessMode, harnessInstanceId, modelSelection } = command.execution;
  return DraftPickSchema.parse({
    selection: { environmentId, harnessInstanceId, modelSelection },
    ...(accessMode ? { accessMode } : {}),
  });
}

function draftEmpty(fields: DraftFields): boolean {
  return (
    fields.text === "" &&
    (fields.attachments?.length ?? 0) === 0 &&
    fields.quote === undefined &&
    (fields.places?.length ?? 0) === 0
  );
}

const entryMatchesScope = (entryKey: string, scope: MessageOutboxScope) => {
  const sep = entryKey.indexOf(":");
  return sep > 0
    ? matchesOutboxScope(entryKey.slice(0, sep), scope)
    : "except" in scope && scope.except.size === 0;
};

function draftFilesScope(entryKey: string, userId: string): LocalAttachmentDraftScope | null {
  const first = entryKey.indexOf(":");
  const prefix = `${userId}:`;
  if (first <= 0 || !entryKey.startsWith(prefix, first + 1)) return null;
  const deploymentId = entryKey.slice(0, first);
  const target = entryKey.slice(first + 1 + prefix.length);
  if (!target || target.startsWith(dictatedKeyPrefix)) return null;
  return target.startsWith(newTaskKeyPrefix)
    ? { kind: "new-task", deploymentId, userId, draftId: target.slice(newTaskKeyPrefix.length) }
    : { deploymentId, userId, threadId: target };
}

/** Spaces alone are saved as typed, but they are nothing to come back to. */
export function draftHasContent(draft: ThreadDraft): boolean {
  return draft.text.trim() !== "" || !draftEmpty({ ...draftFields(draft), text: "" });
}
