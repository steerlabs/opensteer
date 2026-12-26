export { storageUnavailable } from "./message-outbox-records.js";
import { browserMessageRecords, forgetTaskStartJournals } from "./message-outbox-records.js";
import { hostApi } from "@opensteer/protocol";
import {
  createMessageOutboxStorage,
  draftSendKey,
  heldThread,
  initializeMessageOutbox,
  messageDraftParts,
  type DraftPick,
  type ExecutionSelection,
  type HostClient,
  type MessageRecordStorage,
  type PendingSendCommand,
  type PendingStartCommand,
  type SentExecution,
  type StoredMessage,
  startsManager,
} from "@opensteer/client/host";
import type { ClientScope } from "@opensteer/client/connections";
import {
  MessageContentSchema,
  type ArtifactContentPart,
  type CompactionSendChoice,
  type ContentPart,
  type PlaceContentPart,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  composerDraftKey,
  composerDrafts,
  homeDraftId,
  managerDraftId,
  type createComposerDraftStore,
} from "../components/composer-drafts.js";

type ComposerDraftStore = ReturnType<typeof createComposerDraftStore>;

export function initializeBrowserMessageOutbox(
  client: HostClient,
  records: MessageRecordStorage = browserMessageRecords(),
): void {
  void forgetTaskStartJournals().catch(() => {});
  const storage = createMessageOutboxStorage(records);
  initializeMessageOutbox(client, {
    storage,
    legacy: {
      load: async (scope) => browserLegacyMessages(scope).map(({ command }) => ({ command })),
      has: (scope, id) =>
        browserLegacyMessages(scope).some(({ command }) => command.idempotencyKey === id),
      remove: async (scope, id) => {
        for (const { key, command } of browserLegacyMessages(scope))
          if (command.idempotencyKey === id) globalThis.localStorage.removeItem(key);
      },
    },
    drafts: {
      restore: (scope, entry, isCurrent) =>
        composerDrafts.transaction((drafts) =>
          isCurrent()
            ? restoreComposerDraft(
                drafts,
                scope,
                entry,
                (threadId) => heldThread(client.getSnapshot(), threadId)?.environmentId,
              )
            : "occupied",
        ),
      leaveTask: async (scope, start) => {
        const { threadId } = start.command;
        // Unconfirmed, it can have arrived after all: then the task is there, and so are its words.
        if (!threadId || heldThread(client.getSnapshot(), threadId)) return;
        await composerDrafts.move(
          composerDraftKey(draftOwner(scope), { kind: "thread", threadId }),
          writtenAt(scope, start.command),
          (held, written) => [held, written].filter((words) => words.trim()).join("\n\n"),
        );
      },
    },
  });
}

const draftOwner = ({ deploymentId, viewerId }: ClientScope) => ({
  deploymentId,
  userId: viewerId,
});

/** The draft a message was written in. */
function writtenAt(scope: ClientScope, command: StoredMessage["command"]): string {
  return composerDraftKey(
    draftOwner(scope),
    command.type === "thread.start"
      ? { kind: "task", draftId: command.chat ? managerDraftId : homeDraftId }
      : { kind: "thread", threadId: command.threadId },
  );
}

function browserLegacyMessages(scope: ClientScope) {
  const prefix = `opensteer:pending-send:v1:${encodeURIComponent(scope.deploymentId)}:${encodeURIComponent(scope.viewerId)}:`;
  let keys: string[];
  try {
    keys = Object.keys(globalThis.localStorage);
  } catch {
    return [];
  }
  return keys.flatMap((key) => {
    if (!key.startsWith(prefix)) return [];
    try {
      const raw = globalThis.localStorage.getItem(key);
      if (raw === null || new TextEncoder().encode(raw).byteLength > 10 * 1024 * 1024) return [];
      const command = hostApi["commands.dispatch"].payload.parse(JSON.parse(raw));
      return command.type === "thread.sendMessage" &&
        command.threadId === decodeURIComponent(key.slice(prefix.length))
        ? [{ key, command }]
        : [];
    } catch {
      return [];
    }
  });
}

/** The pick a message carried, as a draft holds it. A task's own computer is not part of one. */
function sentPick(execution: SentExecution | undefined, environmentId: string | undefined) {
  if (!execution || !environmentId) return undefined;
  const { accessMode, harnessInstanceId, modelSelection } = execution;
  return {
    selection: { environmentId, harnessInstanceId, modelSelection },
    ...(accessMode ? { accessMode } : {}),
  } satisfies DraftPick;
}

/**
 * Edit's hand-back: the message goes above the words already in the draft it
 * was written in, with its files, places, quote and AI; nothing of the draft is lost.
 */
export function restoreComposerDraft(
  drafts: ComposerDraftStore,
  scope: ClientScope,
  entry: StoredMessage,
  environmentOf: (threadId: string) => string | undefined,
): "restored" | "occupied" {
  const { command } = entry;
  const start = command.type === "thread.start";
  const quotedMessageId = start ? undefined : command.quotedMessageId;
  const key = writtenAt(scope, command);
  const held = drafts.read(key);
  if (held?.recoveredSendKeys?.includes(entry.localId)) return "restored";
  const sameReply =
    held?.revision &&
    draftSendKey(scope, start ? key : command.threadId, held.revision) === entry.localId;
  if (held?.quote && quotedMessageId && held.quote.messageId !== quotedMessageId) return "occupied";
  const parts = messageDraftParts(command.content);
  const pick =
    held?.pick ??
    sentPick(command.execution, start ? command.environmentId : environmentOf(command.threadId));
  const above = (text: string) =>
    sameReply ? text : text.trim() ? `${parts.body}\n\n${text}` : parts.body;
  const places = sameReply ? [] : parts.places;
  const files = parts.attachments
    .filter(
      (part) =>
        !sameReply && !held?.files.some((file) => file.part?.artifactId === part.artifactId),
    )
    .map((part) => ({
      part,
      mediaType: part.mediaType,
      name: part.name,
      sizeBytes: part.sizeBytes ?? 0,
    }));
  const quote =
    held?.quote ??
    (quotedMessageId ? { messageId: quotedMessageId, attribution: "", excerpt: "" } : null);
  const restored = drafts.restore(
    key,
    {
      text: above(held?.text ?? ""),
      files: [...files, ...(held?.files ?? [])],
      places: [...places, ...(held?.places ?? [])],
      editId: held?.editId,
      quote,
      pick,
      updatedAt: Date.now(),
      recoveredSendKeys: [...(held?.recoveredSendKeys ?? []), entry.localId].slice(-40),
    },
    { edit: above, files, places, quote: held?.quote ? null : quote },
  );
  if (!restored) throw new Error("The draft could not be saved.");
  return "restored";
}

/**
 * A message ready to be kept and sent: its words, its files and its key,
 * fixed together. Sending it again under that key is the same message.
 */
export interface PendingSubmission {
  /** `auto` reaches the agent while it works; `queue` waits for its reply to end. */
  readonly delivery?: "auto" | "queue";
  readonly execution?: SentExecution | undefined;
  readonly freshContext?: boolean;
  readonly compaction?: CompactionSendChoice;
  readonly places?: readonly PlaceContentPart[];
  /** Exact content, where the words were edited as parts rather than typed. */
  readonly content?: readonly ContentPart[];
  readonly attachments: readonly ArtifactContentPart[];
  readonly body: string;
  readonly idempotencyKey: string;
  readonly quotedMessageId?: string;
}

function submissionContent(submission: PendingSubmission) {
  const text = submission.body.trim();
  return MessageContentSchema.parse(
    submission.content ?? [
      ...(text ? [{ text, type: "text" as const }] : []),
      ...(submission.places ?? []),
      ...submission.attachments,
    ],
  );
}

/** Where and on what a new task starts. */
export interface TaskStartChoice {
  readonly selection: ExecutionSelection;
  readonly accessMode: ThreadAccessMode;
  readonly folder?: string | null | undefined;
  readonly groupId?: string | null | undefined;
  /** It is a personal manager, which is a chat in a folder of its own. */
  readonly manager?: boolean;
}

/** A new task and its first message as the one command the Home takes them in. */
export function startTaskCommand(
  submission: PendingSubmission,
  { accessMode, folder, groupId, manager, selection }: TaskStartChoice,
): PendingStartCommand {
  const { environmentId, harnessInstanceId, modelSelection } = selection;
  const content = submissionContent(submission);
  return {
    environmentId,
    execution: { accessMode, harnessInstanceId, modelSelection },
    ...(manager
      ? startsManager(content)
      : { content, ...(folder ? { folder } : {}), ...(groupId ? { groupId } : {}) }),
    idempotencyKey: submission.idempotencyKey,
    type: "thread.start",
  };
}

/**
 * The exact command a message is sent as: its words, the places it includes,
 * then its files in the order they were added. An attachments-only message
 * has no text part.
 */
export function sendMessageCommand(
  threadId: string,
  submission: PendingSubmission,
): PendingSendCommand {
  return {
    content: submissionContent(submission),
    ...(submission.execution ? { execution: submission.execution } : {}),
    ...(submission.freshContext
      ? { freshContext: true }
      : submission.compaction
        ? { compaction: submission.compaction }
        : {}),
    delivery: submission.delivery ?? "auto",
    idempotencyKey: submission.idempotencyKey,
    // Only the source id travels: the Host looks the quoted message up under
    // this reader's authority rather than trusting an excerpt a client wrote.
    ...(submission.quotedMessageId ? { quotedMessageId: submission.quotedMessageId } : {}),
    threadId,
    type: "thread.sendMessage",
  };
}
