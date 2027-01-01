import { useDraftVersion } from "./use-draft-version.js";
import { classifyClientFailure, type ClientFailure } from "@opensteer/client/connections";
import { type ArtifactContentPart, type Attachment } from "@opensteer/core";
import {
  attachmentDiskFullMessage,
  attachmentReservationExpiry,
  isAttachmentReservationStale,
  mutationIdempotencyKey,
  stageAttachment,
  type HostClient,
} from "@opensteer/client/host";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  DraftEditTargetSchema,
  type CompleteDraftEdit,
  type DraftAttachment,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import type { PastedImages } from "../../modules/composer-editor/index.js";
import type { DraftPaste } from "../../modules/composer-editor/paste-events.js";
import {
  discardAttachmentSource,
  openChatDraftFile,
  type AttachmentSource,
  type LocalAttachmentDraftScope,
} from "../platform/attachment-draft-files.js";
import { failureWords } from "../ui/client-feedback.js";
import {
  addAttachments,
  forgetCopy,
  pasteAttachments,
  pickAttachments,
  useAdding,
  type AttachmentTarget,
} from "./attach.js";

/**
 * One file on the draft. `localUri` names this phone's private copy; it is
 * null for a file the Host already holds that this phone has no copy of, such
 * as one in a queued message taken back to edit. Such a file is sent by
 * reference once the Host confirms it is still ready.
 */
export interface ComposerAttachment extends DraftAttachment {
  /** Why the last upload or check did not finish, in words; null otherwise. */
  readonly error: string | null;
  /** False when the Host refused the file itself, so trying again cannot help. */
  readonly retryable: boolean;
}

export interface DraftAttachments {
  readonly items: readonly ComposerAttachment[];
  /** Every chosen file is here and on the Host, so the message can go with all of them. */
  readonly settled: boolean;
  /** Out of reach: files not yet uploaded wait, and go by themselves once it is back. */
  readonly waiting: boolean;
  /** Why a file was not added, until the next pick or until it is dismissed. */
  readonly notice: string | null;
  dismissNotice(): void;
  /** Opens the system's picker, and adds what is chosen in it. */
  pick(from: "photos" | "files"): Promise<void>;
  /** Adds a photo the camera just took. */
  take(photo: AttachmentSource): Promise<void>;
  /** Adds images pasted into the message field, as temporary files the paste wrote. */
  paste(pasted: PastedImages): Promise<void>;
  readonly pasteTarget?: string | undefined;
  /** Takes files a claimed message now carries off the strip; nothing is discarded. */
  release(keys: readonly string[]): void;
  remove(key: string): void;
  /**
   * Puts files back on the strip, ahead of anything added since: a refused
   * message's, or a queued message's taken back to edit. Each is checked with
   * the Host before it can be sent again.
   */
  restore(returned: readonly RestoredAttachment[]): void;
  retry(key: string): void;
  /**
   * Renews any finished upload whose Host reservation is expired or about to expire;
   * true while any file is uploading or being renewed, so sending waits.
   */
  renew(): boolean;
}

export interface RestoredAttachment {
  readonly localUri: string | null;
  readonly part: ArtifactContentPart;
}

/** Identifies a file on the strip, with or without a copy on this phone. */
export function attachmentKey(item: Pick<DraftAttachment, "attachmentId" | "localUri">): string {
  return item.localUri ?? `host:${item.attachmentId ?? ""}`;
}

export function sameDraftAttachmentKeys(
  saved: readonly DraftAttachment[],
  shown: readonly DraftAttachment[],
): boolean {
  return (
    saved.length === shown.length &&
    saved.every((item, index) => attachmentKey(item) === attachmentKey(shown[index]!))
  );
}

const PasteTargetSchema = DraftEditTargetSchema.extend({ draftId: z.string().optional() });
const nativePasteStores = new WeakSet<ThreadDraftStore>();
const pasteNotices = new WeakMap<
  ThreadDraftStore,
  Set<(target: string, notice: string | null) => void>
>();

/** A draft to add files to, as it was when the person chose them: a sent or retired one takes none. */
function draftTarget(
  drafts: ThreadDraftStore,
  files: LocalAttachmentDraftScope,
  draftKey: string,
  complete: CompleteDraftEdit,
): AttachmentTarget {
  return {
    held: () => drafts.readDraft(files.deploymentId, files.userId, draftKey)?.attachments ?? [],
    holder: "message",
    keep: (picked, refuses) =>
      complete((draft) => {
        const attached = draft?.attachments ?? [];
        if (refuses(attached)) return null;
        const item: DraftAttachment = {
          attachmentId: null,
          localUri: picked.localUri,
          mediaType: picked.mediaType,
          name: picked.name,
          sizeBytes: picked.sizeBytes,
          status: "staged",
        };
        return { attachments: [...attached, item] };
      }),
    scope: files,
  };
}

/** The native loader can finish after its editor has left the view hierarchy. */
export function receiveNativeDraftPastes(
  drafts: ThreadDraftStore,
  subscribe: (listener: (event: DraftPaste) => void) => () => void,
): () => void {
  nativePasteStores.add(drafts);
  const unsubscribe = subscribe(({ target, pasted }) => {
    let parsed: ReturnType<typeof PasteTargetSchema.safeParse>;
    try {
      parsed = PasteTargetSchema.safeParse(JSON.parse(target));
    } catch {
      for (const image of pasted.images) discardAttachmentSource({ ...image, temporary: true });
      return;
    }
    if (!parsed.success) {
      for (const image of pasted.images) discardAttachmentSource({ ...image, temporary: true });
      return;
    }
    const { draftId, deploymentId, threadId, userId, editId } = parsed.data;
    const files: LocalAttachmentDraftScope =
      draftId === undefined
        ? { deploymentId, threadId, userId }
        : { kind: "new-task", deploymentId, draftId, userId };
    void pasteAttachments(
      draftTarget(drafts, files, threadId, (change) =>
        drafts.completeEdit({ deploymentId, threadId, userId, editId }, change),
      ),
      pasted,
    ).then(
      (notice) => {
        for (const receive of pasteNotices.get(drafts) ?? []) receive(target, notice);
      },
      () => {},
    );
  });
  return () => {
    nativePasteStores.delete(drafts);
    unsubscribe();
  };
}

// A native stack may keep two copies of the same draft mounted. Only one copy
// uploads a file at a time; when that copy leaves, the surviving one can take
// over the same reservation instead of leaving it stuck as "uploading".
const uploadOwners = new WeakMap<ThreadDraftStore, Map<string, AbortController>>();
const uploadObservers = new WeakMap<ThreadDraftStore, Set<() => void>>();

function uploadScopeKey(scope: {
  readonly deploymentId: string;
  readonly userId: string;
  readonly draftKey: string;
  readonly attachment: string;
}): string {
  return JSON.stringify([scope.deploymentId, scope.userId, scope.draftKey, scope.attachment]);
}

function acquireUpload(
  drafts: ThreadDraftStore,
  key: string,
  controller: AbortController,
): boolean {
  let owners = uploadOwners.get(drafts);
  if (owners === undefined) {
    owners = new Map();
    uploadOwners.set(drafts, owners);
  }
  if (owners.has(key)) return false;
  owners.set(key, controller);
  return true;
}

function releaseUpload(
  drafts: ThreadDraftStore,
  key: string,
  controller: AbortController,
  notify: boolean,
): void {
  const owners = uploadOwners.get(drafts);
  if (owners?.get(key) !== controller) return;
  owners.delete(key);
  if (notify) for (const observer of uploadObservers.get(drafts) ?? []) observer();
}

const noConnection = () => () => {};

/**
 * The files on a draft. A picked file is copied into the app's own storage
 * first, then reserved and uploaded from that copy, so a relaunch can finish an
 * upload the picker's short-lived file could not. The strip is saved with the
 * draft; work the app was closed during resumes on the next mount, asking the
 * Host first what it already holds.
 *
 * Where the strip is saved and where its copies live are given separately: a
 * new task's first message is filed under a reserved key on
 * this phone and its files belong to no Thread at all, until the Thread it
 * starts exists to own them.
 */
export function useDraftAttachments(options: {
  readonly client: HostClient | null;
  readonly drafts: ThreadDraftStore;
  /** The draft-store key: a Thread id, or a first message's reserved local key. */
  readonly draftKey: string;
  /** Where this phone's private copies of these files live. */
  readonly files: LocalAttachmentDraftScope;
}): DraftAttachments {
  const { client, draftKey, drafts } = options;
  const { deploymentId, userId } = options.files;
  // Out of reach, a file waits to upload rather than failing; it goes once the connection is back.
  const readyRevision = useSyncExternalStore(client?.connection.subscribe ?? noConnection, () => {
    const state = client?.connection.getSnapshot();
    return state?.phase === "ready" ? state.readyRevision : null;
  });
  const ready = readyRevision !== null;
  const readyNow = useRef(ready);
  readyNow.current = ready;
  const draftVersion = useDraftVersion(drafts, deploymentId, userId, draftKey);
  // The scope is held by its own parts so that a caller's fresh object each
  // render does not restart uploads. A local scope is never a Thread scope.
  const fileThreadId = "kind" in options.files ? null : options.files.threadId;
  const newTaskDraftId =
    "kind" in options.files && options.files.kind === "new-task" ? options.files.draftId : null;
  const files = useMemo<LocalAttachmentDraftScope>(
    () =>
      fileThreadId !== null
        ? { deploymentId, threadId: fileThreadId, userId }
        : newTaskDraftId !== null
          ? { deploymentId, draftId: newTaskDraftId, kind: "new-task", userId }
          : { deploymentId, kind: "home-intro", userId },
    [deploymentId, fileThreadId, newTaskDraftId, userId],
  );
  const adding = useAdding(files);
  const pasteTarget =
    nativePasteStores.has(drafts) && (fileThreadId !== null || newTaskDraftId !== null)
      ? JSON.stringify({
          ...drafts.captureEdit(deploymentId, userId, draftKey),
          ...(newTaskDraftId === null ? {} : { draftId: newTaskDraftId }),
        })
      : undefined;
  const [items, setItems] = useState<readonly ComposerAttachment[]>(() =>
    (drafts.readDraft(deploymentId, userId, draftKey)?.attachments ?? []).map((item) => ({
      ...item,
      error: item.status === "error" ? "This file did not finish uploading." : null,
      retryable: true,
    })),
  );
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (pasteTarget === undefined) return;
    const listeners = pasteNotices.get(drafts) ?? new Set();
    pasteNotices.set(drafts, listeners);
    const receive = (target: string, notice: string | null) => {
      if (target === pasteTarget) setNotice(notice);
    };
    listeners.add(receive);
    return () => {
      listeners.delete(receive);
    };
  }, [drafts, pasteTarget]);
  const saved = useRef(items);
  const latest = useRef(items);
  const localDirty = useRef(false);
  const localRevision = useRef(0);
  const pendingWrites = useRef(0);
  const controllers = useRef(new Map<string, AbortController>());
  const reservationKeys = useRef(new Map<string, string>());
  // Files the connection interrupted, by the ready revision they failed under:
  // they go again by themselves once the connection is back, not on a tap.
  const interrupted = useRef(new Map<string, number>());
  const mounted = useRef(true);
  const ownerKey = useCallback(
    (attachment: string) => uploadScopeKey({ attachment, deploymentId, draftKey, userId }),
    [deploymentId, draftKey, userId],
  );

  const update = useCallback((key: string, change: Partial<ComposerAttachment>) => {
    localDirty.current = true;
    localRevision.current += 1;
    setItems((current) =>
      current.map((item) => (attachmentKey(item) === key ? { ...item, ...change } : item)),
    );
  }, []);

  const syncFromStore = useCallback(() => {
    if (localDirty.current || pendingWrites.current > 0) return;
    const stored = drafts.readDraft(deploymentId, userId, draftKey)?.attachments ?? [];
    const current = saved.current.map(({ error: _error, retryable: _retryable, ...item }) => item);
    if (JSON.stringify(stored) === JSON.stringify(current)) return;
    const keys = new Set(stored.map(attachmentKey));
    for (const [key, controller] of controllers.current) {
      if (!keys.has(key)) {
        controller.abort();
        controllers.current.delete(key);
        releaseUpload(drafts, ownerKey(key), controller, false);
      }
    }
    const prior = new Map(saved.current.map((item) => [attachmentKey(item), item]));
    const next = stored.map((item) => {
      const held = item.status === "error" ? prior.get(attachmentKey(item)) : undefined;
      const sameError = held?.status === "error" ? held : null;
      return {
        ...item,
        error:
          item.status === "error"
            ? (sameError?.error ?? "This file did not finish uploading.")
            : null,
        retryable: sameError?.retryable ?? true,
      };
    });
    saved.current = next;
    latest.current = next;
    setItems(next);
  }, [deploymentId, draftKey, drafts, ownerKey, userId]);

  useEffect(() => {
    syncFromStore();
  }, [draftVersion, syncFromStore]);

  const upload = useCallback(
    (item: ComposerAttachment) => {
      if (!mounted.current || !client) return;
      const key = attachmentKey(item);
      if (controllers.current.has(key) || !readyNow.current) return;
      const controller = new AbortController();
      const revision = client.connection.getSnapshot().readyRevision;
      if (!acquireUpload(drafts, ownerKey(key), controller)) return;
      controllers.current.set(key, controller);
      interrupted.current.delete(key);
      update(key, { error: null, status: "uploading" });
      const complete = drafts.reserveEdit(deploymentId, userId, draftKey);
      const remember = (change: Partial<DraftAttachment>) => {
        void complete((draft) => {
          const attachments = draft?.attachments;
          if (!attachments?.some((file) => attachmentKey(file) === key)) return null;
          return {
            attachments: attachments.map((file) =>
              attachmentKey(file) === key ? { ...file, ...change } : file,
            ),
          };
        }).catch(() => {
          if (mounted.current) setNotice("These attachments could not be saved on this phone.");
        });
      };
      const reservationKey =
        reservationKeys.current.get(key) ??
        (item.localUri ? `attachment:${draftFileId(item.localUri)}` : "");
      void stage(client, files, item, reservationKey, controller.signal, (attachmentId) => {
        if (controller.signal.aborted) return;
        remember({ attachmentId });
        update(key, { attachmentId });
      }).then(
        (attachment) => {
          if (controller.signal.aborted) return;
          const expiresAt = attachmentReservationExpiry(attachment);
          const ready = {
            attachmentId: attachment.id,
            expiresAt,
            mediaType: attachment.mediaType,
            name: attachment.name,
            sizeBytes: attachment.sizeBytes,
            status: "ready" as const,
          };
          remember(ready);
          update(key, ready);
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          const failure = classifyClientFailure(error);
          if (failure.kind === "transport") {
            const connection = client.connection.getSnapshot();
            interrupted.current.set(key, revision);
            if (connection.phase !== "ready" || connection.readyRevision !== revision) {
              // Back to waiting, holding its reservation; this copy no longer
              // owns an upload, so the next ready connection starts one.
              controllers.current.delete(key);
              releaseUpload(drafts, ownerKey(key), controller, false);
              update(key, { error: null, status: "staged" });
              return;
            }
          }
          update(key, {
            error:
              failure.reason === "disk-full"
                ? attachmentDiskFullMessage
                : (failureWords(error, uploadWords, "This file could not be uploaded.") ??
                  "This file could not be uploaded."),
            retryable: item.localUri !== null && retryable(failure),
            status: "error",
          });
        },
      );
    },
    [client, deploymentId, draftKey, drafts, files, ownerKey, update, userId],
  );

  const renew = useCallback((): boolean => {
    const now = Date.now();
    let renewing = false;
    for (const item of latest.current) {
      if (item.status !== "ready" && item.status !== "error") renewing = true;
      if (!expiryDue(item, client !== null && readyNow.current, now)) continue;
      renewing = true;
      const key = attachmentKey(item);
      if (item.expiresAt === undefined) {
        // The Host says until when it holds this file, or that it no longer does.
        const asked: ComposerAttachment = {
          ...item,
          error: null,
          retryable: true,
          status: "staged",
        };
        latest.current = latest.current.map((candidate) =>
          attachmentKey(candidate) === key ? asked : candidate,
        );
        update(key, asked);
        upload(asked);
        continue;
      }
      if (item.localUri === null) {
        const expired: Partial<ComposerAttachment> = {
          error: "This file is no longer available. Remove it and attach it again.",
          expiresAt: null,
          retryable: false,
          status: "error",
        };
        latest.current = latest.current.map((candidate) =>
          attachmentKey(candidate) === key ? { ...candidate, ...expired } : candidate,
        );
        update(key, expired);
        continue;
      }
      // The old reservation is the Host's to expire; this phone still has the bytes.
      reservationKeys.current.set(key, mutationIdempotencyKey("attachment"));
      const renewed: ComposerAttachment = {
        ...item,
        attachmentId: null,
        error: null,
        expiresAt: null,
        retryable: true,
        status: "staged",
      };
      latest.current = latest.current.map((candidate) =>
        attachmentKey(candidate) === key ? renewed : candidate,
      );
      update(key, renewed);
      upload(renewed);
    }
    return renewing;
  }, [client, update, upload]);

  const resume = useCallback(() => {
    if (!mounted.current || !client) return;
    const now = Date.now();
    if (latest.current.some((item) => expiryDue(item, readyNow.current, now))) renew();
    const revision = client.connection.getSnapshot().readyRevision;
    for (const item of latest.current) {
      const failedUnder = interrupted.current.get(attachmentKey(item));
      if (
        item.status === "staged" ||
        item.status === "uploading" ||
        (item.status === "error" && failedUnder !== undefined && failedUnder < revision)
      )
        upload(item);
    }
  }, [client, renew, upload]);

  // What the strip holds is saved with the draft, so a relaunch shows it again.
  useEffect(() => {
    latest.current = items;
    if (items === saved.current) return;
    const previous = saved.current.map(({ error: _error, retryable: _retryable, ...item }) => item);
    saved.current = items;
    const savedRevision = localRevision.current;
    pendingWrites.current += 1;
    let savedSuccessfully = true;
    void drafts
      .writeDraftAttachments(
        deploymentId,
        userId,
        draftKey,
        items.map(({ error: _error, retryable: _retryable, ...kept }) => kept),
        previous,
      )
      .then(() => {
        for (const item of items) {
          if (item.status !== "ready" && item.status !== "error") continue;
          const key = attachmentKey(item);
          const controller = controllers.current.get(key);
          if (controller === undefined) continue;
          controllers.current.delete(key);
          const durable = drafts
            .readDraft(deploymentId, userId, draftKey)
            ?.attachments?.find((entry) => attachmentKey(entry) === key);
          releaseUpload(
            drafts,
            ownerKey(key),
            controller,
            durable?.status === "staged" || durable?.status === "uploading",
          );
        }
      })
      .catch(() => {
        savedSuccessfully = false;
        if (mounted.current) setNotice("These attachments could not be saved on this phone.");
        for (const item of items) {
          if (item.status !== "ready" && item.status !== "error") continue;
          const key = attachmentKey(item);
          const controller = controllers.current.get(key);
          if (controller === undefined) continue;
          controllers.current.delete(key);
          releaseUpload(drafts, ownerKey(key), controller, false);
        }
      })
      .finally(() => {
        pendingWrites.current -= 1;
        if (
          savedSuccessfully &&
          pendingWrites.current === 0 &&
          localRevision.current === savedRevision
        ) {
          localDirty.current = false;
          syncFromStore();
        }
        resume();
      });
  }, [deploymentId, draftKey, drafts, items, ownerKey, resume, syncFromStore, userId]);

  // Work the app was closed during picks up where the Host left it.
  useEffect(() => {
    mounted.current = true;
    resume();
    const owned = controllers.current;
    return () => {
      mounted.current = false;
      for (const [key, controller] of owned) {
        controller.abort();
        releaseUpload(drafts, ownerKey(key), controller, true);
      }
      owned.clear();
    };
  }, [drafts, ownerKey, resume]);

  useEffect(() => {
    let observers = uploadObservers.get(drafts);
    if (observers === undefined) {
      observers = new Set();
      uploadObservers.set(drafts, observers);
    }
    observers.add(resume);
    return () => {
      observers?.delete(resume);
    };
  }, [drafts, resume]);

  useEffect(() => {
    resume();
  }, [items, ready, readyRevision, resume]);

  const attach = async (
    add: (target: AttachmentTarget) => Promise<string | null>,
  ): Promise<void> => {
    setNotice(null);
    const complete = drafts.reserveEdit(deploymentId, userId, draftKey);
    const problem = await add(draftTarget(drafts, files, draftKey, complete));
    if (!mounted.current) return;
    setNotice(problem);
    syncFromStore();
  };

  const remove = (key: string): void => {
    const item = latest.current.find((candidate) => attachmentKey(candidate) === key);
    const controller = controllers.current.get(key);
    controller?.abort();
    controllers.current.delete(key);
    reservationKeys.current.delete(key);
    if (controller !== undefined) releaseUpload(drafts, ownerKey(key), controller, false);
    localDirty.current = true;
    localRevision.current += 1;
    setItems((current) => current.filter((candidate) => attachmentKey(candidate) !== key));
    if (item?.localUri) forgetCopy(files, item.localUri);
    // Taken out before sending, so nothing will reference it. A refusal (it is
    // bound to a message, or already gone) leaves it to the Host.
    if (item?.attachmentId)
      void client?.discardAttachment(item.attachmentId).catch(() => undefined);
  };

  const retry = (key: string): void => {
    const item = latest.current.find((candidate) => attachmentKey(candidate) === key);
    if (item) upload(item);
  };

  const release = (keys: readonly string[]): void => {
    const leaving = new Set(keys);
    for (const key of leaving) reservationKeys.current.delete(key);
    localDirty.current = true;
    localRevision.current += 1;
    setItems((current) => current.filter((item) => !leaving.has(attachmentKey(item))));
  };

  const restore = (returned: readonly RestoredAttachment[]): void => {
    const held = new Set(latest.current.map(attachmentKey));
    const added = returned
      .map(({ localUri, part }): ComposerAttachment => ({
        attachmentId: part.artifactId,
        error: null,
        localUri,
        mediaType: part.mediaType,
        name: part.name,
        retryable: true,
        sizeBytes: part.sizeBytes ?? 0,
        status: "uploading",
      }))
      .filter((item) => !held.has(attachmentKey(item)));
    localDirty.current = true;
    localRevision.current += 1;
    setItems((current) => [...added, ...current]);
    for (const item of added) upload(item);
  };

  return {
    dismissNotice: () => setNotice(null),
    items,
    notice,
    paste: (pasted) => attach((target) => pasteAttachments(target, pasted)),
    pasteTarget,
    pick: (from) => attach((target) => pickAttachments(target, from)),
    take: (photo) => attach((target) => addAttachments(target, [photo])),
    release,
    remove,
    renew,
    restore,
    retry,
    settled: !adding && items.every((item) => draftAttachmentPart(item) !== null),
    waiting: !ready,
  };
}

/**
 * Whether a finished upload may be gone by now. Drafts from before the phone kept its expiry have
 * none (`null` is a file that never expires): only the Host can tell, once it can be asked.
 */
function expiryDue(item: DraftAttachment, reachable: boolean, now: number): boolean {
  if (item.status !== "ready") return false;
  return item.expiresAt === undefined
    ? reachable
    : isAttachmentReservationStale(item.expiresAt, now);
}

/** What a message carries for a file the Host holds, or null while it does not. */
export function draftAttachmentPart(item: DraftAttachment): ArtifactContentPart | null {
  return item.status === "ready" && item.attachmentId !== null
    ? {
        artifactId: item.attachmentId,
        mediaType: item.mediaType,
        name: item.name,
        sizeBytes: item.sizeBytes,
        type: "artifact",
      }
    : null;
}

/** Deletes this phone's copies of files a message the Host acknowledged carries. */
export function forgetDraftFiles(
  scope: LocalAttachmentDraftScope,
  localUris: readonly (string | null)[],
): void {
  for (const localUri of localUris) if (localUri) forgetCopy(scope, localUri);
}

async function stage(
  client: HostClient,
  scope: LocalAttachmentDraftScope,
  item: DraftAttachment,
  reservationKey: string,
  signal: AbortSignal,
  onReserved: (attachmentId: string) => void,
): Promise<Attachment> {
  const { attachmentId } = item;
  if (item.localUri === null) {
    // A file the Host holds and this phone has no copy of: it is sent by
    // reference, so it can only be confirmed, never uploaded again.
    if (attachmentId === null) throw new Error("This file is missing. Remove it.");
    const known = await client.getAttachment(attachmentId);
    if (
      known.state !== "ready" ||
      isAttachmentReservationStale(attachmentReservationExpiry(known))
    ) {
      throw new Error("This file is no longer available. Remove it and attach it again.");
    }
    return known;
  }
  return stageAttachment(client, {
    attachmentId,
    deploymentId: scope.deploymentId,
    mediaType: item.mediaType,
    name: item.name,
    onReserved,
    // Named after the private copy until renewed, so a relaunch asks for the same
    // reservation rather than a second one for the same file.
    reservationKey,
    signal,
    sizeBytes: item.sizeBytes,
    source: openChatDraftFile(scope, item.localUri),
  });
}

function draftFileId(localUri: string): string {
  return /([0-9a-f-]{36})\.draft$/u.exec(localUri)?.[1] ?? localUri;
}

const uploadWords = { label: "upload this file", done: "uploaded" } as const;

/** Only a refusal of this very file stops it; anything else may go next time. */
function retryable(failure: ClientFailure): boolean {
  return (
    failure.kind !== "rejection" || failure.reason === "disk-full" || failure.code === "not_found"
  );
}
