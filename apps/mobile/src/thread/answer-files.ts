import { classifyClientFailure } from "@opensteer/client/connections";
import { mutationIdempotencyKey, stageAttachment, type HostClient } from "@opensteer/client/host";
import {
  attachmentMessageMaxBytes,
  attachmentMessageMaxCount,
  type ArtifactContentPart,
} from "@opensteer/core";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { PastedImages } from "../../modules/composer-editor/index.js";
import {
  discardPastedImage,
  importPastedImage,
  openChatDraftFile,
  pickChatFile,
  pickChatPhoto,
  removeHeldDraftFiles,
  removeChatDraftFile,
  type HeldAttachmentDraftScope,
  type PickedAttachmentSource,
} from "../platform/attachment-draft-files.js";
import { failureWords } from "../ui/client-feedback.js";

/** One file attached to one question's answer, or added to a waiting message being edited. */
export interface AnswerFile {
  /** This phone's private copy, which names the file on the tray. */
  readonly key: string;
  readonly fieldId: string;
  readonly mediaType: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly status: "failed" | "ready" | "uploading";
  /** Why the upload did not finish, in words; null otherwise. */
  readonly error: string | null;
  /** False when the Host refused the file itself, so trying again cannot help. */
  readonly retryable: boolean;
  /** What the answer carries once the Host holds every byte; null until then. */
  readonly part: ArtifactContentPart | null;
}

export interface AnswerFiles {
  readonly items: readonly AnswerFile[];
  /** Why a file was not added, until the next pick or until it is dismissed. */
  readonly notice: string | null;
  /** Every file is on the Host, so the answer can go. */
  readonly settled: boolean;
  /** The finished uploads attached to each question, by its id. */
  readonly parts: ReadonlyMap<string, readonly ArtifactContentPart[]>;
  pick(fieldId: string, kind: "file" | "photo"): Promise<void>;
  paste(fieldId: string, pasted: PastedImages): Promise<void>;
  remove(key: string): void;
  retry(key: string): void;
  dismissNotice(): void;
  /** The Host took the answer and holds its files now: this phone's copies go, nothing is discarded. */
  release(): void;
  /** The question was set aside: its uploads stop and the Host forgets them. */
  discard(): void;
  /**
   * Uploads again any finished file the Host would no longer take, unsent past its
   * reservation; true while one of them is going up again, so the answer waits.
   */
  refresh(): boolean;
}

interface FileRecord {
  attachmentId: string | null;
  controller: AbortController | null;
  reservationKey: string;
  /** When the Host stops holding the finished upload for an answer; null until it has it. */
  expiresAt: number | null;
}

/** A finished upload this close to its expiry goes up again before the answer is sent. */
const expiryMarginMs = 10 * 60_000;

interface TrayState {
  readonly items: readonly AnswerFile[];
  readonly notice: string | null;
}

const attachWords = { label: "attach this file", done: "attached" } as const;
const noState: TrayState = { items: [], notice: null };

/**
 * The files a person is attaching to one Request's answers, or to one message they edit. It
 * outlives the
 * card and the composer that show it, as the Request's session does, so an
 * upload goes on while the person moves between questions or screens.
 */
class AnswerFileTray {
  readonly #client: HostClient;
  readonly #scope: HeldAttachmentDraftScope;
  readonly #records = new Map<string, FileRecord>();
  readonly #listeners = new Set<() => void>();
  #state: TrayState = noState;

  constructor(client: HostClient, scope: HeldAttachmentDraftScope) {
    this.#client = client;
    this.#scope = scope;
  }

  get client(): HostClient {
    return this.#client;
  }

  get busy(): boolean {
    return this.#state.items.length > 0;
  }

  get id(): string {
    return this.#scope.kind === "answer" ? this.#scope.requestId : this.#scope.messageId;
  }

  get #subject(): string {
    return this.#scope.kind === "answer" ? "An answer" : "A message";
  }

  readonly snapshot = (): TrayState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #set(state: TrayState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }

  #patch(key: string, change: Partial<AnswerFile>): void {
    this.#set({
      ...this.#state,
      items: this.#state.items.map((item) => (item.key === key ? { ...item, ...change } : item)),
    });
  }

  /** The same limits a message keeps, over every question's files together. */
  #refusal(sizeBytes: number, name: string): string | null {
    const { items } = this.#state;
    if (items.length >= attachmentMessageMaxCount)
      return `${this.#subject} holds at most ${attachmentMessageMaxCount} files.`;
    if (items.reduce((sum, item) => sum + item.sizeBytes, sizeBytes) > attachmentMessageMaxBytes)
      return `${name} would take this past ${attachmentMessageMaxBytes / 1_048_576} MB.`;
    return null;
  }

  #keep(fieldId: string, picked: PickedAttachmentSource): boolean {
    const refusal = this.#refusal(picked.sizeBytes, picked.name);
    if (refusal !== null) {
      this.#forgetCopy(picked.localUri);
      this.#set({ ...this.#state, notice: refusal });
      return false;
    }
    const key = picked.localUri;
    this.#records.set(key, {
      attachmentId: null,
      controller: null,
      expiresAt: null,
      reservationKey: mutationIdempotencyKey("attachment:answer"),
    });
    this.#set({
      notice: null,
      items: [
        ...this.#state.items,
        {
          error: null,
          fieldId,
          key,
          mediaType: picked.mediaType,
          name: picked.name,
          part: null,
          retryable: true,
          sizeBytes: picked.sizeBytes,
          status: "uploading",
        },
      ],
    });
    this.#upload(key);
    return true;
  }

  readonly pick = async (fieldId: string, kind: "file" | "photo"): Promise<void> => {
    if (this.#state.items.length >= attachmentMessageMaxCount) {
      this.#set({
        ...this.#state,
        notice: `${this.#subject} holds at most ${attachmentMessageMaxCount} files.`,
      });
      return;
    }
    try {
      const picked =
        kind === "photo" ? await pickChatPhoto(this.#scope) : await pickChatFile(this.#scope);
      if (picked !== null) this.#keep(fieldId, picked);
    } catch (error) {
      this.#set({
        ...this.#state,
        notice: failureWords(error, attachWords, "This file could not be attached.") ?? null,
      });
    }
  };

  readonly paste = async (fieldId: string, pasted: PastedImages): Promise<void> => {
    const waiting = [...pasted.images];
    let problem: string | null = null;
    for (let image = waiting.shift(); image !== undefined; image = waiting.shift()) {
      let picked: PickedAttachmentSource;
      try {
        picked = await importPastedImage(this.#scope, image);
      } catch (error) {
        problem = failureWords(error, attachWords, "A pasted image could not be attached.");
        continue;
      }
      if (!this.#keep(fieldId, picked)) {
        for (const rest of waiting) discardPastedImage(rest.uri);
        return;
      }
    }
    const notice =
      problem ??
      (pasted.tooLarge > 0
        ? "A pasted image is too large to attach."
        : pasted.failed > 0
          ? "A pasted image could not be read."
          : null);
    if (notice !== null) this.#set({ ...this.#state, notice });
  };

  #upload(key: string): void {
    const record = this.#records.get(key);
    const item = this.#state.items.find((candidate) => candidate.key === key);
    if (!record || !item) return;
    record.controller?.abort();
    const controller = new AbortController();
    record.controller = controller;
    this.#patch(key, { error: null, retryable: true, status: "uploading" });
    void (async () => {
      try {
        const attachment = await stageAttachment(this.#client, {
          attachmentId: record.attachmentId,
          deploymentId: this.#scope.deploymentId,
          mediaType: item.mediaType,
          name: item.name,
          onReserved: (attachmentId) => {
            record.attachmentId = attachmentId;
          },
          reservationKey: record.reservationKey,
          signal: controller.signal,
          sizeBytes: item.sizeBytes,
          source: openChatDraftFile(this.#scope, key),
        });
        if (controller.signal.aborted) return;
        record.attachmentId = attachment.id;
        record.expiresAt = Date.parse(attachment.expiresAt);
        this.#patch(key, {
          part: {
            artifactId: attachment.id,
            mediaType: attachment.mediaType,
            name: attachment.name,
            sizeBytes: attachment.sizeBytes,
            type: "artifact",
          },
          status: "ready",
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        const failure = classifyClientFailure(error);
        this.#patch(key, {
          error:
            failureWords(error, attachWords, "This file did not finish uploading.") ??
            "This file did not finish uploading.",
          part: null,
          // Only a refusal of this very file stops it; anything else may go next time.
          retryable: failure.kind !== "rejection" || failure.code === "not_found",
          status: "failed",
        });
      } finally {
        if (record.controller === controller) record.controller = null;
      }
    })();
  }

  readonly retry = (key: string): void => {
    this.#upload(key);
  };

  readonly refresh = (): boolean => {
    const stale = Date.now() + expiryMarginMs;
    let refreshing = false;
    for (const item of this.#state.items) {
      const record = this.#records.get(item.key);
      if (!record) continue;
      if (item.status === "uploading") refreshing = true;
      if (item.status !== "ready" || record.expiresAt === null || record.expiresAt > stale)
        continue;
      // The old reservation is the Host's to expire; this phone still has the bytes.
      record.attachmentId = null;
      record.expiresAt = null;
      record.reservationKey = mutationIdempotencyKey("attachment:answer");
      this.#patch(item.key, { part: null });
      this.#upload(item.key);
      refreshing = true;
    }
    return refreshing;
  };

  readonly remove = (key: string): void => {
    const record = this.#records.get(key);
    this.#records.delete(key);
    record?.controller?.abort();
    if (record?.attachmentId)
      void this.#client.discardAttachment(record.attachmentId).catch(() => {});
    this.#forgetCopy(key);
    this.#set({ ...this.#state, items: this.#state.items.filter((item) => item.key !== key) });
  };

  readonly dismissNotice = (): void => {
    if (this.#state.notice !== null) this.#set({ ...this.#state, notice: null });
  };

  readonly release = (): void => {
    for (const [key, record] of this.#records) {
      record.controller?.abort();
      this.#forgetCopy(key);
    }
    this.#records.clear();
    this.#set(noState);
  };

  readonly discard = (): void => {
    for (const key of this.#records.keys()) this.remove(key);
    this.#set(noState);
  };

  #forgetCopy(localUri: string): void {
    try {
      removeChatDraftFile(this.#scope, localUri);
    } catch {
      // A copy outside this scope was never this tray's to delete.
    }
  }
}

/** Oldest idle tray out first, as Request sessions are kept. */
const trayLimit = 32;
const trays = new Map<string, AnswerFileTray>();
/** People whose answer copies left from an earlier launch were cleared in this one. */
const swept = new Set<string>();

function answerFileTray(
  key: string,
  client: HostClient,
  scope: HeldAttachmentDraftScope,
): AnswerFileTray {
  const existing = trays.get(key);
  if (existing !== undefined && existing.client === client) return existing;
  existing?.discard();
  const person = JSON.stringify([scope.deploymentId, scope.userId]);
  if (!swept.has(person)) {
    swept.add(person);
    // No tray outlives the app, so copies no tray holds belong to what is already closed.
    try {
      removeHeldDraftFiles(scope, new Set([...trays.values()].map((tray) => tray.id)));
    } catch {
      // Tried again next launch.
    }
  }
  const created = new AnswerFileTray(client, scope);
  trays.set(key, created);
  if (trays.size > trayLimit) {
    for (const [id, tray] of trays) {
      if (!tray.busy) {
        trays.delete(id);
        break;
      }
    }
  }
  return created;
}

const noTray: AnswerFiles = {
  dismissNotice: () => undefined,
  discard: () => undefined,
  items: [],
  notice: null,
  parts: new Map(),
  paste: async () => undefined,
  pick: async () => undefined,
  refresh: () => false,
  release: () => undefined,
  remove: () => undefined,
  retry: () => undefined,
  settled: true,
};
const noSubscription = () => () => undefined;
const noSnapshot = () => noState;

/**
 * The files attached to a Request's answers on this phone, shared by every
 * surface answering it. Once the question is no longer open, whoever closed it,
 * they are set aside. Empty until the client knows who and where it is.
 */
export function useAnswerFiles(input: {
  readonly hostClient: HostClient;
  readonly requestId: string;
  /** The question is still waiting on an answer. */
  readonly open: boolean;
}): AnswerFiles {
  const { requestId } = input;
  return useHeldFiles(input.hostClient, { kind: "answer", requestId }, input.open);
}

/** The files added to the waiting message being edited, and none while none is. */
export function useEditFiles(hostClient: HostClient, messageId: string | null): AnswerFiles {
  return useHeldFiles(hostClient, messageId === null ? null : { kind: "edit", messageId }, true);
}

function useHeldFiles(
  hostClient: HostClient,
  held: { kind: "answer"; requestId: string } | { kind: "edit"; messageId: string } | null,
  open: boolean,
): AnswerFiles {
  const { deploymentId, user } = hostClient.getSnapshot();
  const userId = user?.id ?? null;
  const tray =
    held !== null && deploymentId !== null && userId !== null
      ? answerFileTray(JSON.stringify([deploymentId, userId, held]), hostClient, {
          deploymentId,
          userId,
          ...held,
        })
      : null;
  const state = useSyncExternalStore(
    tray?.subscribe ?? noSubscription,
    tray?.snapshot ?? noSnapshot,
  );
  useEffect(() => {
    if (tray === null) return;
    // Answered on another device, dismissed or withdrawn: nothing will send these.
    if (!open) tray.discard();
    else tray.refresh();
  }, [tray, open]);
  return useMemo(() => {
    if (tray === null) return noTray;
    const parts = new Map<string, ArtifactContentPart[]>();
    for (const item of state.items) {
      if (item.part === null) continue;
      parts.set(item.fieldId, [...(parts.get(item.fieldId) ?? []), item.part]);
    }
    return {
      dismissNotice: tray.dismissNotice,
      discard: tray.discard,
      items: state.items,
      notice: state.notice,
      parts,
      paste: tray.paste,
      pick: tray.pick,
      refresh: tray.refresh,
      release: tray.release,
      remove: tray.remove,
      retry: tray.retry,
      settled: state.items.every((item) => item.status === "ready"),
    };
  }, [tray, state]);
}

/** Test seam: forget every tray between cases. */
export function resetAnswerFilesForTests(): void {
  trays.clear();
}
