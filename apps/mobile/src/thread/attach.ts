import { attachmentMessageMaxBytes, attachmentMessageMaxCount } from "@opensteer/core";
import { useSyncExternalStore } from "react";
import type { PastedImages } from "../../modules/composer-editor/index.js";
import {
  AttachmentProblem,
  chooseFiles,
  choosePhotos,
  discardAttachmentSource,
  importAttachment,
  removeChatDraftFile,
  type AttachmentSource,
  type LocalAttachmentDraftScope,
  type PickedAttachmentSource,
} from "../platform/attachment-draft-files.js";
import { failureWords } from "../ui/client-feedback.js";

/**
 * The one way a file gets onto a message or an answer, whether it was taken, picked or pasted:
 * copied to this phone's private storage first, held to the same limits, and refused in the same
 * words. One that cannot be added never stops the others.
 */

/** A message's draft or an answer's tray, as something to add files to. */
export interface AttachmentTarget {
  readonly holder: "message" | "answer";
  readonly scope: LocalAttachmentDraftScope;
  /** What it holds now. */
  readonly held: () => readonly Sized[];
  /**
   * Adds one, unless `refuses` it beside what is held at that moment. False when it was not
   * added: refused, or what it was for has gone.
   */
  readonly keep: (
    picked: PickedAttachmentSource,
    refuses: (held: readonly Sized[]) => boolean,
  ) => Promise<boolean>;
}

interface Sized {
  readonly sizeBytes: number;
}

const attachWords = { label: "attach this file", done: "attached" } as const;

/**
 * The drafts and answers files are being copied for now, with how many batches each. A file joins
 * only once its copy is saved, so one sent before the last has joined would go without the rest.
 */
const adding = new Map<string, number>();
const addingObservers = new Set<() => void>();
const scopeKey = (scope: LocalAttachmentDraftScope) =>
  JSON.stringify(Object.entries(scope).sort(([a], [b]) => (a < b ? -1 : 1)));

function changeAdding(scope: LocalAttachmentDraftScope, by: 1 | -1): void {
  const key = scopeKey(scope);
  const batches = (adding.get(key) ?? 0) + by;
  if (batches > 0) adding.set(key, batches);
  else adding.delete(key);
  for (const observer of addingObservers) observer();
}

function subscribeAdding(observer: () => void): () => void {
  addingObservers.add(observer);
  return () => addingObservers.delete(observer);
}

/** Whether chosen files are still on their way onto this draft or answer. */
export function useAdding(scope: LocalAttachmentDraftScope | null): boolean {
  const key = scope && scopeKey(scope);
  return useSyncExternalStore(subscribeAdding, () => key !== null && adding.has(key));
}

/** Why no more can be added, or null while there is room. */
export function attachmentsFull(holder: AttachmentTarget["holder"], held: number): string | null {
  if (held < attachmentMessageMaxCount) return null;
  return `${holder === "message" ? "A message" : "An answer"} holds at most ${attachmentMessageMaxCount} files.`;
}

/** Opens the system's picker and adds what is chosen. Every answer says why something was not added, or null. */
export async function pickAttachments(
  target: AttachmentTarget,
  from: "photos" | "files",
): Promise<string | null> {
  const full = attachmentsFull(target.holder, target.held().length);
  if (full !== null) return full;
  let chosen: readonly AttachmentSource[];
  try {
    chosen =
      from === "photos"
        ? await choosePhotos(attachmentMessageMaxCount - target.held().length)
        : await chooseFiles();
  } catch (error) {
    return problemWords(error);
  }
  return addAttachments(target, chosen);
}

/** Adds the images a paste held, saying so when it held some that could not be read. */
export function pasteAttachments(
  target: AttachmentTarget,
  pasted: PastedImages,
): Promise<string | null> {
  return addAttachments(
    target,
    pasted.images.map((image) => ({ ...image, temporary: true })),
    [
      ...Array<string>(pasted.tooLarge).fill("A pasted image is too large to attach."),
      ...Array<string>(pasted.failed).fill("A pasted image could not be read."),
    ],
  );
}

export async function addAttachments(
  target: AttachmentTarget,
  sources: readonly AttachmentSource[],
  /** Why others chosen with these never became a file. */
  lost: readonly string[] = [],
): Promise<string | null> {
  changeAdding(target.scope, 1);
  try {
    return await addEach(target, sources, lost);
  } finally {
    changeAdding(target.scope, -1);
  }
}

async function addEach(
  target: AttachmentTarget,
  sources: readonly AttachmentSource[],
  lost: readonly string[],
): Promise<string | null> {
  // Why files were left out: how many, and each reason once, said of the first file it met.
  let left = 0;
  const reasons = new Map<string, string>();
  const leave = (words: string, name = "") => {
    left += 1;
    const reason = name === "" ? words : words.replaceAll(name, "");
    if (!reasons.has(reason)) reasons.set(reason, words);
  };
  for (const [index, source] of sources.entries()) {
    const full = attachmentsFull(target.holder, target.held().length);
    if (full !== null) {
      for (const rest of sources.slice(index)) {
        discardAttachmentSource(rest);
        leave(full);
      }
      break;
    }
    let picked: PickedAttachmentSource;
    try {
      picked = await importAttachment(target.scope, source);
    } catch (error) {
      const words = problemWords(error);
      if (words !== null) leave(words, source.name);
      continue;
    }
    let refusal: string | null = null;
    try {
      const kept = await target.keep(picked, (held) => {
        refusal = refuse(target.holder, held, picked);
        return refusal !== null;
      });
      if (kept) continue;
    } catch {
      forgetCopy(target.scope, picked.localUri);
      leave("This file could not be saved on this phone.");
      continue;
    }
    forgetCopy(target.scope, picked.localUri);
    if (refusal === null) {
      // The draft was sent or the question closed meanwhile: nothing here has anywhere to go.
      for (const rest of sources.slice(index + 1)) discardAttachmentSource(rest);
      return null;
    }
    leave(refusal, picked.name);
  }
  for (const words of lost) leave(words);
  if (left === 0) return null;
  const said = [...reasons.values()].join(" ");
  return left === 1 ? said : `${left} files were not added. ${said}`;
}

function refuse(
  holder: AttachmentTarget["holder"],
  held: readonly Sized[],
  picked: PickedAttachmentSource,
): string | null {
  const full = attachmentsFull(holder, held.length);
  if (full !== null) return full;
  const total = held.reduce((sum, file) => sum + file.sizeBytes, picked.sizeBytes);
  return total > attachmentMessageMaxBytes
    ? `${picked.name} would take this ${holder} past ${attachmentMessageMaxBytes / 1_048_576} MB.`
    : null;
}

function problemWords(error: unknown): string | null {
  return error instanceof AttachmentProblem
    ? error.message
    : failureWords(error, attachWords, "A file could not be attached.");
}

/** Deletes this phone's private copy of a file that is no longer attached. */
export function forgetCopy(scope: LocalAttachmentDraftScope, localUri: string): void {
  try {
    removeChatDraftFile(scope, localUri);
  } catch {
    // Already gone, or never this scope's: there is nothing left to delete.
  }
}
