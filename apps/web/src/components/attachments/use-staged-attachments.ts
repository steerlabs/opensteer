import {
  classifyClientFailure,
  isMissingClientResource,
  type ClientFailure,
} from "@opensteer/client/connections";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  AttachmentMediaTypeSchema,
  AttachmentNameSchema,
  attachmentMaxBytes,
  attachmentMessageMaxBytes,
  attachmentMessageMaxCount,
  type ArtifactContentPart,
  type Attachment,
} from "@opensteer/core";
import {
  bringFile,
  broughtFileId,
  fileMention,
  FileNotTaken,
  fileNotTakenText,
  homeFailureText,
  mutationIdempotencyKey,
  attachmentDiskFullMessage,
  attachmentReservationExpiry,
  isAttachmentReservationStale,
  stageAttachment,
  type FileSearchPlace,
  type HostClient,
} from "@opensteer/client/host";
import { formatBytes } from "../../app-model.js";
import { composerDrafts, type ComposerDraft, type DraftFile } from "../composer-drafts.js";
import { isInlineImageType } from "@opensteer/client/composer-shelf";
import { artifactPart } from "./attachment-parts.js";
import { prepareUploadFile, UploadPreparationError } from "./upload-file.js";

/** Where staged files go: one Deployment, reached through one signed-in client. */
export interface AttachmentTarget {
  readonly client: HostClient;
  /** The draft these files belong to; its key names the Thread, user and deployment. */
  readonly scope: string;
  readonly deploymentId: string;
  /**
   * The folder the task works in, or would once started. A file too large to attach goes there
   * instead, and the message names it. Without one such a file is refused.
   */
  readonly place?: FileSearchPlace;
  /**
   * What the files go out with. A message's are saved with its composer draft; an answer's, or
   * an edit's of a waiting message, belong to no draft and are kept for this window only.
   */
  readonly holder?: "answer" | "edit" | "message";
}

export interface StagedAttachment {
  readonly error: string | null;
  /** Which part of what is sent takes the file, as one question of an answer; null for a message. */
  readonly slot: string | null;
  readonly localId: string;
  readonly mediaType: string;
  /** How the message names a large file once it is in the task's folder; null until then. */
  readonly mention: string | null;
  readonly mentionPlace?: string | undefined;
  readonly name: string;
  /** How much of a large file is there, from 0 to 1. */
  readonly progress: number | null;
  /** What the message carries once the Host holds every byte; null until then. */
  readonly part: ArtifactContentPart | null;
  readonly previewUrl: string | null;
  /** False when the Host refused the file itself, so trying again cannot help. */
  readonly retryable: boolean;
  readonly sizeBytes: number;
  /** `waiting`: the connection is not ready; it uploads, or is checked, once it is back. */
  readonly status: "checking" | "failed" | "ready" | "uploading" | "waiting";
}

export interface StagedAttachments {
  readonly items: readonly StagedAttachment[];
  /** Why files the person chose were not added, until they add or dismiss. */
  readonly notice: string | null;
  add(files: readonly File[], slot?: string): void;
  dismissNotice(): void;
  /** Forgets files a sent message now carries. They are the message's now, so nothing is discarded. */
  release(localIds: readonly string[]): void;
  /** Forgets files a message held for sending already carries, wherever the tray found them. */
  releaseSent(parts: readonly ArtifactContentPart[]): void;
  remove(localId: string): void;
  /** Hands a message's attachments back, checked against the Host before they can be sent again. */
  restore(files: readonly DraftFile[]): void;
  retry(localId: string): void;
  /**
   * Uploads again any finished file the Host would no longer take, unsent past
   * its reservation; true while one is going up again, so what carries it waits.
   */
  renew(): boolean;
}

/** What a staged file needs that the page never draws. */
interface StagedRecord {
  attachmentId: string | null;
  /** When the Host stops holding the finished upload for a send; null until it has it. */
  expiresAt: number | null;
  controller: AbortController | null;
  /** The ready revision a dropped connection failed it under; it goes again once that changes. */
  interruptedAt: number | null;
  mediaType: string;
  name: string;
  /** What the draft saves for it, known before a reload's check against the Host confirms it. */
  part: ArtifactContentPart | null;
  /** Whether `source` is already what the Host receives (see `prepareUploadFile`). */
  prepared: boolean;
  previewUrl: string | null;
  reservationKey: string;
  sizeBytes: number;
  /** Too large to attach: it goes to the task's folder in pieces. */
  readonly large: boolean;
  /** The person's own bytes; null for a file handed back from a message, which has none here. */
  source: Blob | null;
}

interface State {
  readonly items: readonly StagedAttachment[];
  readonly notice: string | null;
}

const noItems: readonly StagedAttachment[] = [];
const noState: State = { items: noItems, notice: null };
const fallbackMediaType = "application/octet-stream";
const addAgain = "This file didn't finish. Remove it and add it again.";

/** A relative link belongs to one task or to one folder on one computer. */
function mentionPlace(place: FileSearchPlace | null): string | undefined {
  if (!place) return undefined;
  return JSON.stringify(
    "threadId" in place
      ? ["thread", place.threadId]
      : ["folder", place.environmentId, place.folder],
  );
}

export function draftFile(item: StagedAttachment): DraftFile {
  return {
    mediaType: item.mediaType,
    name: item.name,
    part: item.part,
    ...(item.mention ? { mention: item.mention, mentionPlace: item.mentionPlace } : {}),
    sizeBytes: item.sizeBytes,
  };
}

/** Whether two saved file lists carry the same files, regardless of object key order. */
export function sameDraftFiles(first: readonly DraftFile[], second: readonly DraftFile[]): boolean {
  return (
    first.length === second.length &&
    first.every((file, index) => {
      const other = second[index]!;
      return (
        file.mediaType === other.mediaType &&
        file.name === other.name &&
        file.sizeBytes === other.sizeBytes &&
        file.mention === other.mention &&
        file.mentionPlace === other.mentionPlace &&
        (file.part === null) === (other.part === null) &&
        file.part?.artifactId === other.part?.artifactId &&
        file.part?.mediaType === other.part?.mediaType &&
        file.part?.name === other.part?.name &&
        file.part?.sizeBytes === other.part?.sizeBytes
      );
    })
  );
}

/**
 * The files one draft holds before they are sent. Each one is reserved and
 * uploaded the moment it is chosen, or once the connection is ready, so a
 * message only waits on bytes still in flight. A retry continues the same reservation with the same bytes (see
 * `stageAttachment`).
 *
 * They belong to the draft rather than to a composer, so leaving does not stop
 * an upload and coming back finds it. What the draft saves survives a reload;
 * a file still uploading then has no bytes left and asks to be added again.
 */
class StagedFiles {
  readonly client: HostClient;
  readonly #scope: string;
  readonly #deploymentId: string;
  readonly #holder: "answer" | "edit" | "message";
  #place: FileSearchPlace | null;
  #draft: Pick<ComposerDraft, "editId" | "files"> | null = null;
  #state: State = noState;
  #unchecked: string[] = [];
  /** Its draft was discarded and may yet be taken back: uploads go on, the draft is left alone. */
  #asideFromDraft = false;
  readonly #records = new Map<string, StagedRecord>();
  readonly #listeners = new Set<() => void>();
  #unwatch: (() => void) | null = null;
  #readyRevision: number | null = null;

  constructor(target: AttachmentTarget) {
    this.client = target.client;
    this.#scope = target.scope;
    this.#deploymentId = target.deploymentId;
    this.#holder = target.holder ?? "message";
    this.#place = target.place ?? null;
    if (this.#holder !== "message") return;
    this.#draft = composerDrafts.read(target.scope);
    const saved = this.#draft?.files ?? [];
    if (saved.length > 0)
      this.#state = { items: saved.map((file) => this.#saved(file)), notice: null };
  }

  /** A file a saved draft holds: checked against the Host before it can be sent. */
  #saved(file: DraftFile): StagedAttachment {
    const localId = globalThis.crypto.randomUUID();
    const part = file.part;
    this.#records.set(localId, {
      attachmentId: part?.artifactId ?? null,
      controller: null,
      expiresAt: null,
      interruptedAt: null,
      mediaType: file.mediaType,
      name: file.name,
      part,
      prepared: true,
      previewUrl: null,
      large: file.mention !== undefined,
      reservationKey: mutationIdempotencyKey("attachment"),
      sizeBytes: file.sizeBytes,
      source: null,
    });
    if (part) this.#unchecked.push(localId);
    const mention =
      file.mentionPlace && (!this.#place || file.mentionPlace === mentionPlace(this.#place))
        ? (file.mention ?? null)
        : null;
    return {
      error: part || mention ? null : addAgain,
      localId,
      mediaType: file.mediaType,
      mention,
      mentionPlace: mention ? file.mentionPlace : undefined,
      name: file.name,
      part: null,
      previewUrl: null,
      progress: null,
      retryable: false,
      sizeBytes: file.sizeBytes,
      slot: null,
      status: part || (mention && !this.#place) ? "checking" : mention ? "ready" : "failed",
    };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    this.#watch();
    return () => {
      this.#listeners.delete(listener);
      this.#dropIfIdle();
    };
  };

  #ready(): boolean {
    return this.client.connection.getSnapshot().phase === "ready";
  }

  /** Files that waited for the connection, or that it dropped, go again once it is back. */
  #watch(): void {
    if (this.#unwatch) return;
    this.#readyRevision = this.client.connection.getSnapshot().readyRevision;
    this.#unwatch = this.client.connection.subscribe(() => {
      const { phase, readyRevision } = this.client.connection.getSnapshot();
      if (phase !== "ready" || readyRevision === this.#readyRevision) return;
      this.#readyRevision = readyRevision;
      for (const item of this.#state.items) {
        const record = this.#records.get(item.localId);
        if (!record || record.controller) continue;
        const interrupted =
          item.status === "failed" &&
          record.interruptedAt !== null &&
          record.interruptedAt < readyRevision;
        if (item.status === "waiting" || interrupted) this.retry(item.localId);
      }
    });
  }

  /** Whether a failure is the connection's, and if so, parks the file as waiting. */
  #interrupted(
    localId: string,
    record: StagedRecord,
    revision: number,
    failure: ClientFailure,
  ): boolean {
    if (failure.kind !== "transport") return false;
    const connection = this.client.connection.getSnapshot();
    record.interruptedAt = revision;
    if (connection.phase === "ready") {
      if (connection.readyRevision === revision) return false;
      this.retry(localId);
      return true;
    }
    this.#patch(localId, { error: null, part: null, retryable: false, status: "waiting" });
    return true;
  }

  readonly snapshot = (): State => this.#state;

  /** A task not started yet may move to another folder or computer: its large files go there. */
  moveTo(place: FileSearchPlace | null): void {
    const destination = mentionPlace(place);
    if (destination === mentionPlace(this.#place)) return;
    this.#place = place;
    for (const item of this.#state.items) {
      const record = this.#records.get(item.localId);
      if (!record?.large) continue;
      // The signed-in draft can arrive before the list of computers. Hold its link until
      // the destination is known, even if a different attachment finishes in the meantime.
      if (!place) {
        record.controller?.abort();
        record.controller = null;
        if (item.mention || record.source)
          this.#patch(item.localId, { status: "checking", error: null, progress: null });
        continue;
      }
      if (item.mention && item.mentionPlace === destination) {
        this.#patch(item.localId, { status: "ready", error: null });
        continue;
      }
      this.#patch(item.localId, { mention: null, mentionPlace: undefined, progress: null });
      if (record.source) this.#upload(item.localId);
      else this.#patch(item.localId, { error: addAgain, retryable: false, status: "failed" });
    }
  }

  /** Starts the checks a saved draft's files are waiting on. */
  begin(): void {
    const waiting = this.#unchecked;
    this.#unchecked = [];
    for (const localId of waiting) this.#check(localId);
  }

  get aside(): boolean {
    return this.#asideFromDraft;
  }

  setAside(): void {
    this.#asideFromDraft = true;
  }

  takeBack(): void {
    if (sessions.get(this.#scope) !== this || this.#holder !== "message") return;
    this.#draft = composerDrafts.read(this.#scope);
    this.#asideFromDraft = false;
    this.#saveFiles();
  }

  dispose(): void {
    this.#unwatch?.();
    this.#unwatch = null;
    for (const record of this.#records.values()) forget(record);
    this.#records.clear();
    this.#unchecked = [];
    if (sessions.get(this.#scope) === this) sessions.delete(this.#scope);
  }

  #dropIfIdle(): void {
    if (this.#listeners.size > 0 || this.#records.size > 0) return;
    this.#unwatch?.();
    this.#unwatch = null;
    if (sessions.get(this.#scope) === this) sessions.delete(this.#scope);
  }

  #set(state: State): void {
    const filesChanged = state.items !== this.#state.items;
    this.#state = state;
    for (const listener of this.#listeners) listener();
    if (filesChanged && !this.#asideFromDraft && this.#holder === "message") this.#saveFiles();
  }

  #saveFiles(): void {
    const files = this.#state.items.map((item) =>
      draftFile({ ...item, part: item.part ?? this.#records.get(item.localId)?.part ?? null }),
    );
    void composerDrafts
      .transaction((drafts) => {
        if (this.#asideFromDraft || sessions.get(this.#scope) !== this) return;
        const held = drafts.read(this.#scope);
        const heldFiles = held?.files ?? [];
        // Sending consumes the draft before releasing its files. A returned
        // message likewise reaches storage before it reaches the tray.
        if (sameDraftFiles(heldFiles, files)) {
          this.#draft = held;
          return;
        }
        // Two windows can share an edit ID or both start without one. Only
        // replace the files this tray saw, never a different window’s files.
        const seenFiles = this.#draft?.files ?? [];
        if (!sameDraftFiles(heldFiles, seenFiles)) return;
        // An empty tray owns no edit ID yet; words may have been cleared and rewritten.
        const expectedEditId = seenFiles.length > 0 ? this.#draft?.editId : undefined;
        if (drafts.update(this.#scope, { files }, expectedEditId))
          this.#draft = drafts.read(this.#scope);
      })
      .catch(() => {});
  }

  #patch(localId: string, change: Partial<StagedAttachment>): void {
    this.#set({
      ...this.#state,
      items: this.#state.items.map((item) =>
        item.localId === localId ? { ...item, ...change } : item,
      ),
    });
  }

  /**
   * Turns the chosen file into what the Host receives, once: named by its
   * bytes, HEIC converted to JPEG, and checked again against the limits with
   * its final size.
   */
  async #prepare(
    localId: string,
    record: StagedRecord,
    source: Blob,
    signal: AbortSignal,
  ): Promise<void> {
    if (record.prepared) return;
    const prepared = await prepareUploadFile(source, record.name, record.mediaType);
    signal.throwIfAborted();
    if (prepared.file !== source) {
      if (record.previewUrl) URL.revokeObjectURL(record.previewUrl);
      record.previewUrl = null;
    }
    record.source = prepared.file;
    record.mediaType = prepared.mediaType;
    record.name = prepared.name;
    record.sizeBytes = prepared.file.size;
    record.prepared = true;
    if (!record.previewUrl && isInlineImageType(record.mediaType))
      record.previewUrl = URL.createObjectURL(prepared.file);
    this.#patch(localId, {
      mediaType: record.mediaType,
      name: record.name,
      previewUrl: record.previewUrl,
      sizeBytes: record.sizeBytes,
    });
    if (record.sizeBytes > attachmentMaxBytes)
      throw new UploadPreparationError(
        `${record.name} is larger than ${formatBytes(attachmentMaxBytes)}.`,
      );
    const total = attachedBytes(this.#records.values());
    if (total > attachmentMessageMaxBytes)
      throw new UploadPreparationError(
        `${record.name} would take this ${this.#holder} past ${formatBytes(attachmentMessageMaxBytes)}.`,
      );
  }

  #upload(localId: string): void {
    const record = this.#records.get(localId);
    const source = record?.source;
    if (!record || !source) return;
    record.controller?.abort();
    record.controller = null;
    record.interruptedAt = null;
    if (!this.#ready()) {
      this.#patch(localId, { error: null, part: null, retryable: false, status: "waiting" });
      return;
    }
    const controller = new AbortController();
    const revision = this.client.connection.getSnapshot().readyRevision;
    record.controller = controller;
    const deploymentId = this.#deploymentId;
    this.#patch(localId, { error: null, part: null, retryable: false, status: "uploading" });
    if (record.large) {
      void this.#bring(localId, record, source as File, controller, revision);
      return;
    }
    void this.#prepare(localId, record, source, controller.signal)
      .then(() =>
        stageAttachment(this.client, {
          attachmentId: record.attachmentId,
          mediaType: record.mediaType,
          name: record.name,
          // A retry continues this reservation rather than making a second one.
          onReserved: (attachmentId) => {
            record.attachmentId = attachmentId;
          },
          reservationKey: record.reservationKey,
          signal: controller.signal,
          sizeBytes: record.sizeBytes,
          source: record.source ?? source,
          deploymentId,
        }),
      )
      .then(
        (attachment) => {
          if (controller.signal.aborted) return;
          record.controller = null;
          record.expiresAt = attachmentReservationExpiry(attachment);
          record.part = artifactPart(attachment);
          this.#patch(localId, { part: record.part, status: "ready" });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          record.controller = null;
          const failure = classifyClientFailure(error);
          if (this.#interrupted(localId, record, revision, failure)) return;
          this.#patch(localId, {
            error:
              error instanceof UploadPreparationError
                ? error.message
                : failure.reason === "disk-full"
                  ? attachmentDiskFullMessage
                  : homeFailureText(error, uploadFailure()),
            retryable:
              !(error instanceof UploadPreparationError) &&
              (failure.provenance !== "host" ||
                failure.retryable ||
                failure.reason === "disk-full" ||
                failure.code === "not_found"),
            status: "failed",
          });
        },
      );
  }

  /** Takes a file too large to attach to the task's folder, going on where an earlier try ended. */
  async #bring(
    localId: string,
    record: StagedRecord,
    file: File,
    { signal }: AbortController,
    revision: number,
  ): Promise<void> {
    try {
      if (!this.#place) throw new FileNotTaken("unavailable");
      const place = this.#place;
      const path = await bringFile(this.client, {
        file,
        name: record.name,
        onProgress: (progress) => this.#patch(localId, { progress }),
        place,
        signal,
        uploadId: await broughtFileId(JSON.stringify([this.#scope, place]), file, signal),
      });
      if (signal.aborted) return;
      record.controller = null;
      const mention = fileMention({ kind: "file", path });
      this.#patch(localId, {
        mention,
        mentionPlace: mentionPlace(place),
        progress: null,
        status: "ready",
      });
    } catch (error) {
      if (signal.aborted) return;
      record.controller = null;
      if (this.#interrupted(localId, record, revision, classifyClientFailure(error))) return;
      this.#patch(localId, {
        error: error instanceof FileNotTaken ? fileNotTakenText[error.status] : uploadFailure(),
        progress: null,
        retryable: true,
        status: "failed",
      });
    }
  }

  #check(localId: string): void {
    const record = this.#records.get(localId);
    if (!record?.attachmentId) return;
    record.controller?.abort();
    record.controller = null;
    record.interruptedAt = null;
    if (!this.#ready()) {
      this.#patch(localId, { error: null, retryable: false, status: "waiting" });
      return;
    }
    const controller = new AbortController();
    const revision = this.client.connection.getSnapshot().readyRevision;
    record.controller = controller;
    this.#patch(localId, { error: null, retryable: false, status: "checking" });
    void recheck(this.client, record.attachmentId, record.mediaType, controller.signal).then(
      ({ attachment, previewUrl }) => {
        if (controller.signal.aborted) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          return;
        }
        record.controller = null;
        record.expiresAt = attachmentReservationExpiry(attachment);
        record.previewUrl = previewUrl;
        record.part = artifactPart(attachment);
        this.#patch(localId, { part: record.part, previewUrl, status: "ready" });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        record.controller = null;
        const failure = classifyClientFailure(error);
        if (this.#interrupted(localId, record, revision, failure)) return;
        const gone = isMissingClientResource(failure);
        this.#patch(localId, {
          error: gone
            ? "This file is no longer available. Remove it and attach it again."
            : "This file couldn't be checked. Try again.",
          retryable: !gone,
          status: "failed",
        });
      },
    );
  }

  readonly add = (files: readonly File[], slot?: string): void => {
    if (files.length === 0) return;
    // The records mirror what the tray holds, and are current between two adds in one event.
    const held = [...this.#records.values()];
    let count = held.length;
    let total = attachedBytes(held);
    const refused: string[] = [];
    const added: StagedAttachment[] = [];
    for (const file of files) {
      const large = file.size > attachmentMaxBytes;
      const name = AttachmentNameSchema.safeParse(file.name || defaultName(file.type));
      const label = name.success ? name.data : file.name || "A pasted file";
      if (!name.success) {
        refused.push(`${label} has a name the Host cannot store.`);
      } else if (count >= attachmentMessageMaxCount) {
        refused.push(
          `${this.#holder === "answer" ? "An answer" : "A message"} holds at most ${attachmentMessageMaxCount} files.`,
        );
        break;
      } else if (large && !this.#place) {
        refused.push(`${label} is larger than ${formatBytes(attachmentMaxBytes)}.`);
      } else if (!large && total + file.size > attachmentMessageMaxBytes) {
        refused.push(
          `${label} would take this ${this.#holder} past ${formatBytes(attachmentMessageMaxBytes)}.`,
        );
      } else {
        const mediaType = AttachmentMediaTypeSchema.safeParse(file.type.toLowerCase());
        const record: StagedRecord = {
          attachmentId: null,
          controller: null,
          expiresAt: null,
          interruptedAt: null,
          large,
          mediaType: mediaType.success ? mediaType.data : fallbackMediaType,
          name: name.data,
          part: null,
          prepared: false,
          previewUrl: null,
          reservationKey: mutationIdempotencyKey("attachment"),
          sizeBytes: file.size,
          source: file,
        };
        if (isInlineImageType(record.mediaType)) record.previewUrl = URL.createObjectURL(file);
        const localId = globalThis.crypto.randomUUID();
        this.#records.set(localId, record);
        added.push({
          error: null,
          localId,
          mediaType: record.mediaType,
          mention: null,
          name: record.name,
          part: null,
          previewUrl: record.previewUrl,
          progress: null,
          retryable: false,
          sizeBytes: record.sizeBytes,
          slot: slot ?? null,
          status: "uploading",
        });
        count += 1;
        if (!large) total += file.size;
      }
    }
    this.#set({
      items: added.length > 0 ? [...this.#state.items, ...added] : this.#state.items,
      notice: refused.length > 0 ? `Not added: ${refused.join(" ")}` : null,
    });
    this.#watch();
    for (const item of added) this.#upload(item.localId);
  };

  readonly restore = (files: readonly DraftFile[]): void => {
    if (files.length === 0) return;
    const added = files.map((file) => this.#saved(file));
    this.#set({ items: [...added, ...this.#state.items], notice: null });
    this.#watch();
    this.begin();
  };

  readonly remove = (localId: string): void => {
    const record = this.#records.get(localId);
    this.#records.delete(localId);
    this.#set({
      ...this.#state,
      items: this.#state.items.filter((item) => item.localId !== localId),
    });
    if (!record) return;
    forget(record);
    // Taken out before sending, so nothing will ever reference it. A refusal
    // (already bound, already gone) leaves it to the Host's own expiry.
    if (record.attachmentId)
      void this.client.discardAttachment(record.attachmentId).catch(() => undefined);
  };

  readonly release = (localIds: readonly string[]): void => {
    const leaving = new Set(localIds);
    for (const localId of leaving) {
      const record = this.#records.get(localId);
      if (record) forget(record);
      this.#records.delete(localId);
    }
    this.#set({
      ...this.#state,
      items: this.#state.items.filter((item) => !leaving.has(item.localId)),
    });
    this.#dropIfIdle();
  };

  readonly releaseSent = (parts: readonly ArtifactContentPart[]): void => {
    const sent = new Set(parts.map((part) => part.artifactId));
    const held = [...this.#records].flatMap(([localId, record]) =>
      record.part && sent.has(record.part.artifactId) ? [localId] : [],
    );
    if (held.length > 0) this.release(held);
  };

  readonly dismissNotice = (): void => this.#set({ ...this.#state, notice: null });

  readonly renew = (): boolean => {
    const now = Date.now();
    let renewing = false;
    for (const item of this.#state.items) {
      const record = this.#records.get(item.localId);
      if (!record) continue;
      if (item.status !== "ready" && item.status !== "failed") renewing = true;
      if (item.status !== "ready" || !isAttachmentReservationStale(record.expiresAt, now)) continue;
      renewing = true;
      record.expiresAt = null;
      record.part = null;
      if (!record.source) {
        this.#patch(item.localId, {
          error: addAgain,
          part: null,
          retryable: false,
          status: "failed",
        });
        continue;
      }
      // The old reservation is the Host's to expire; a new one takes the same bytes.
      record.attachmentId = null;
      record.reservationKey = mutationIdempotencyKey("attachment");
      this.#upload(item.localId);
    }
    return renewing;
  };

  /** Another try: up again with its bytes, or back to the Host for a saved file with none here. */
  readonly retry = (localId: string): void => {
    if (this.#records.get(localId)?.source) this.#upload(localId);
    else this.#check(localId);
  };
}

/** Every draft's files, kept here so an upload outlives the composer that started it. */
const sessions = new Map<string, StagedFiles>();

function stagedFiles(target: AttachmentTarget): StagedFiles {
  const session = sessions.get(target.scope);
  if (session?.client === target.client && !session.aside) return session;
  // A new connection's composer takes over; the draft still holds what was saved.
  session?.dispose();
  const created = new StagedFiles(target);
  sessions.set(target.scope, created);
  return created;
}

/**
 * Sets a discarded draft's files aside, still uploading, until it is decided:
 * taking the discard back returns them to the draft, with their bytes.
 */
export function setAsideStagedFiles(scope: string): {
  readonly forget: () => void;
  readonly takeBack: () => void;
} {
  const session = sessions.get(scope);
  session?.setAside();
  return {
    forget: () => {
      if (session?.aside) session.dispose();
    },
    takeBack: () => session?.takeBack(),
  };
}

/** Stops every draft's uploads, for a person signing out. */
export function discardAllStagedFiles(): void {
  for (const session of sessions.values()) session.dispose();
}

const ignoredFiles: StagedAttachments = {
  add: () => undefined,
  dismissNotice: () => undefined,
  items: noItems,
  notice: null,
  release: () => undefined,
  releaseSent: () => undefined,
  remove: () => undefined,
  renew: () => false,
  restore: () => undefined,
  retry: () => undefined,
};
const noSubscription = () => () => undefined;
const noSnapshot = () => noState;

export function useStagedAttachments(target: AttachmentTarget | null): StagedAttachments {
  const session = target ? stagedFiles(target) : null;
  const state = useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session?.snapshot ?? noSnapshot,
    session?.snapshot ?? noSnapshot,
  );
  useEffect(() => {
    session?.begin();
  }, [session]);
  const place = target?.place ?? null;
  const placeKey = JSON.stringify(place);
  useEffect(() => {
    session?.moveTo(JSON.parse(placeKey) as FileSearchPlace | null);
  }, [placeKey, session]);
  return useMemo(
    () =>
      session
        ? {
            add: session.add,
            dismissNotice: session.dismissNotice,
            items: state.items,
            notice: state.notice,
            release: session.release,
            releaseSent: session.releaseSent,
            remove: session.remove,
            renew: session.renew,
            restore: session.restore,
            retry: session.retry,
          }
        : ignoredFiles,
    [session, state],
  );
}

async function recheck(
  client: HostClient,
  attachmentId: string,
  mediaType: string,
  signal: AbortSignal,
): Promise<{ readonly attachment: Attachment; readonly previewUrl: string | null }> {
  const attachment = await client.getAttachment(attachmentId);
  if (attachment.state !== "ready") throw new UploadPreparationError("Attachment is not ready.");
  if (!isInlineImageType(mediaType)) return { attachment, previewUrl: null };
  const bytes = await client.readAttachment(attachmentId, signal).catch(() => null);
  return {
    attachment,
    previewUrl: bytes ? URL.createObjectURL(new Blob([bytes], { type: mediaType })) : null,
  };
}

function forget(record: StagedRecord): void {
  record.controller?.abort();
  record.controller = null;
  if (record.previewUrl) URL.revokeObjectURL(record.previewUrl);
  record.previewUrl = null;
}

/** What a message's own limit counts: a large file is not in the message. */
function attachedBytes(records: Iterable<StagedRecord>): number {
  let total = 0;
  for (const record of records) if (!record.large) total += record.sizeBytes;
  return total;
}

function defaultName(mediaType: string): string {
  const subtype = mediaType.split("/")[1]?.split(/[+;]/u)[0];
  return subtype ? `pasted.${subtype}` : "pasted-file";
}

/** The file's own fact, never the exception's text or the connection's. */
function uploadFailure(): string {
  return "Couldn’t upload this file.";
}
