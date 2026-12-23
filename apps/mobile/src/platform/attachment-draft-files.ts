import {
  attachmentMaxBytes,
  detectImageMediaType,
  DeploymentIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  UserIdSchema,
} from "@opensteer/core";
import { randomUUID } from "expo-crypto";
import { getDocumentAsync } from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { photoAsJpeg } from "./photo-file.js";
import { shareFileBytes } from "./share-file-bytes.js";
import type { HostClient } from "@opensteer/client/host";
import { discardPastedImage } from "../../modules/composer-editor/files.js";

import type {
  AttachmentDraftScope,
  FirstMessageAttachmentDraftScope,
  LocalAttachmentDraftScope,
} from "./attachment-draft-scope.js";

export type {
  AnswerAttachmentDraftScope,
  AttachmentDraftScope,
  FirstMessageAttachmentDraftScope,
  LocalAttachmentDraftScope,
} from "./attachment-draft-scope.js";

/** Something the person chose to attach, before this phone has a copy of its own. */
export interface AttachmentSource {
  readonly uri: string;
  readonly mediaType: string;
  readonly name: string;
  /** A temporary file the app was handed: gone once it is copied, or not taken. */
  readonly temporary: boolean;
}

/** Why one chosen file cannot be attached, in words for the person. */
export class AttachmentProblem extends Error {}

export interface PickedAttachmentSource {
  readonly file: File;
  readonly localUri: string;
  readonly mediaType: string;
  readonly name: string;
  readonly sizeBytes: number;
}

function userDraftDirectory(scope: { readonly deploymentId: string; readonly userId: string }) {
  return new Directory(
    Paths.document,
    "attachment-drafts",
    DeploymentIdSchema.parse(scope.deploymentId),
    UserIdSchema.parse(scope.userId),
  );
}

function draftDirectory(scope: LocalAttachmentDraftScope): Directory {
  return new Directory(userDraftDirectory(scope), draftLeaf(scope));
}

const answerLeafPrefix = "answer-";

/**
 * Deletes this person's answer copies that no open answer holds. An answer's
 * files live only while the app holds it, so after a restart, or once a
 * question closed elsewhere, nothing else would ever remove them.
 */
export function removeAnswerDraftFiles(
  scope: { readonly deploymentId: string; readonly userId: string },
  keep: ReadonlySet<string>,
): void {
  const directory = userDraftDirectory(scope);
  if (!directory.exists) return;
  for (const entry of directory.list()) {
    if (!(entry instanceof Directory) || !entry.name.startsWith(answerLeafPrefix)) continue;
    if (keep.has(entry.name.slice(answerLeafPrefix.length))) continue;
    try {
      entry.delete();
    } catch {
      // Left for the next sweep.
    }
  }
}

/** The one folder a scope's files live in; a scope that names two is refused. */
function draftLeaf(scope: LocalAttachmentDraftScope): string {
  if (!("kind" in scope)) return ThreadIdSchema.parse(scope.threadId);
  if ("threadId" in scope) return invalidDraftScope();
  switch (scope.kind) {
    case "home-intro":
      return "home-intro";
    case "answer":
      return `${answerLeafPrefix}${RequestIdSchema.parse(scope.requestId)}`;
    case "new-task":
      return /^[\w-]{1,200}$/u.test(scope.draftId)
        ? `new-task-${scope.draftId}`
        : invalidDraftScope();
    default:
      return invalidDraftScope();
  }
}

function invalidDraftScope(): never {
  throw new Error("This attachment draft has an invalid scope.");
}

async function copyToPrivateDraft(
  source: Omit<AttachmentSource, "temporary">,
  scope: LocalAttachmentDraftScope,
): Promise<PickedAttachmentSource> {
  const { mediaType, name } = source;
  const directory = draftDirectory(scope);
  directory.create({ idempotent: true, intermediates: true });
  const chosen = new File(source.uri);
  if (!chosen.exists) throw new AttachmentProblem(`${name} is no longer there. Choose it again.`);
  if (chosen.size > attachmentMaxBytes)
    throw new AttachmentProblem(
      `${name} is over ${attachmentMaxBytes / 1_048_576} MB, which is too large to attach.`,
    );
  const file = new File(directory, `${randomUUID()}.draft`);
  await chosen.copy(file);
  if (!file.exists || file.size !== chosen.size || file.size > attachmentMaxBytes) {
    if (file.exists) file.delete();
    throw new AttachmentProblem(`${name} changed while it was being copied. Choose it again.`);
  }
  // Pickers label files by name or not at all, and the Host refuses a label
  // the bytes contradict, so an image is named by what it holds.
  const handle = file.open();
  let detected: string | null;
  try {
    detected = detectImageMediaType(await handle.readBytes(64));
  } finally {
    handle.close();
  }
  if (
    detected === "image/heic" ||
    detected === "image/heif" ||
    (!detected && /^image\/hei[cf]$/iu.test(mediaType))
  )
    return copyAsJpeg(file, name, scope);
  return {
    file,
    localUri: file.uri,
    mediaType: detected ?? mediaType,
    name,
    sizeBytes: file.size,
  };
}

/** Agents and most apps cannot open a HEIC photo, so its private copy is a JPEG. */
async function copyAsJpeg(
  heic: File,
  name: string,
  scope: LocalAttachmentDraftScope,
): Promise<PickedAttachmentSource> {
  let uri: string;
  try {
    uri = await photoAsJpeg(heic.uri);
  } catch {
    throw new AttachmentProblem(
      `${name} is a HEIC photo this phone could not convert. Export it as JPEG and attach that instead.`,
    );
  } finally {
    heic.delete();
  }
  try {
    return await copyToPrivateDraft(
      { mediaType: "image/jpeg", name: `${name.replace(/\.hei[cf]$/iu, "")}.jpg`, uri },
      scope,
    );
  } finally {
    discardPastedImage(uri);
  }
}

/** The system's Files, several at once. */
export async function chooseFiles(): Promise<readonly AttachmentSource[]> {
  // Not copied by the picker, so a file too large to attach is refused before it is copied.
  const picked = await getDocumentAsync({ copyToCacheDirectory: false, multiple: true });
  if (picked.canceled) return [];
  return picked.assets.map((file) => ({
    mediaType: file.mimeType?.includes("/") ? file.mimeType : "application/octet-stream",
    name: file.name,
    // On Android this is the document itself, never a copy to delete.
    temporary: false,
    uri: file.uri,
  }));
}

/** The system's Photos, up to `room` of them, in the order they were chosen. */
export async function choosePhotos(room: number): Promise<readonly AttachmentSource[]> {
  const picked = await ImagePicker.launchImageLibraryAsync({
    allowsEditing: false,
    allowsMultipleSelection: true,
    base64: false,
    exif: false,
    mediaTypes: ["images"],
    orderedSelection: true,
    preferredAssetRepresentationMode:
      ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    quality: 1,
    selectionLimit: room,
  });
  if (picked.canceled) return [];
  return picked.assets.map((asset) => ({
    mediaType: asset.mimeType ?? "application/octet-stream",
    name: asset.fileName ?? `photo-${randomUUID()}`,
    temporary: true,
    uri: asset.uri,
  }));
}

/** This phone's own copy of a chosen file, which outlives whatever the picker handed over. */
export async function importAttachment(
  scope: LocalAttachmentDraftScope,
  source: AttachmentSource,
): Promise<PickedAttachmentSource> {
  try {
    return await copyToPrivateDraft(source, scope);
  } finally {
    discardAttachmentSource(source);
  }
}

/** Lets go of a chosen file that is not going to be attached. */
export function discardAttachmentSource(source: AttachmentSource): void {
  if (source.temporary) discardPastedImage(source.uri);
}

/** A saved draft URI is opened only within the current authenticated scope. */
function scopedChatDraftFile(scope: LocalAttachmentDraftScope, localUri: string): File {
  const directory = draftDirectory(scope);
  const prefix = `${directory.uri.replace(/\/+$/u, "")}/`;
  if (
    !localUri.startsWith(prefix) ||
    !/^[-0-9a-f]{36}\.draft$/u.test(localUri.slice(prefix.length))
  ) {
    throw new Error("This draft file does not belong to this thread.");
  }
  return new File(localUri);
}

export function openChatDraftFile(scope: LocalAttachmentDraftScope, localUri: string): File {
  const file = scopedChatDraftFile(scope, localUri);
  if (!file.exists) throw new Error("This draft file is no longer on this phone. Pick it again.");
  return file;
}

export function removeChatDraftFile(scope: LocalAttachmentDraftScope, localUri: string): void {
  const file = scopedChatDraftFile(scope, localUri);
  if (file.exists) file.delete();
}

/**
 * Copy a first message's private file into the scope of the Thread it started.
 * The same source always names the same destination. The caller keeps the
 * first message's source until the Thread's pending command has been saved and
 * the first message's own pending record has been cleared successfully.
 */
export async function copyFirstMessageDraftFileToThread(
  intro: FirstMessageAttachmentDraftScope,
  thread: AttachmentDraftScope,
  localUri: string,
): Promise<string | null> {
  const source = scopedChatDraftFile(intro, localUri);
  const directory = draftDirectory(thread);
  if (intro.deploymentId !== thread.deploymentId || intro.userId !== thread.userId) {
    throw new Error("This draft file cannot move to another account or Home.");
  }
  // The pending command already holds an uploaded attachment reference.
  if (!source.exists) return null;
  if (source.size > attachmentMaxBytes) {
    throw new Error("This draft file is no longer on this phone. Pick it again.");
  }
  const destination = new File(directory, source.name);
  if (destination.exists) {
    if (sameDraftBytes(source, destination)) return destination.uri;
    // An interrupted copy may leave a shorter file at this stable URI.
    // A same-size disagreement is not safe to overwrite as a retry.
    if (destination.size >= source.size) {
      throw new Error("The draft copy differs from the selected file. Pick it again.");
    }
    destination.delete();
  }
  directory.create({ idempotent: true, intermediates: true });
  try {
    await source.copy(destination);
  } catch (error) {
    if (destination.exists && !sameDraftBytes(source, destination)) destination.delete();
    throw error;
  }
  if (!sameDraftBytes(source, destination)) {
    if (destination.exists) destination.delete();
    throw new Error("The selected file changed while it was being copied. Pick it again.");
  }
  return destination.uri;
}

function sameDraftBytes(source: File, destination: File): boolean {
  const digest = source.md5;
  return (
    source.exists &&
    destination.exists &&
    destination.size === source.size &&
    digest !== null &&
    digest === destination.md5
  );
}

/** Native share sheet for a Host original; the temporary copy is app-owned. */
export async function shareChatAttachment(
  client: HostClient,
  attachmentId: string,
  name: string,
): Promise<void> {
  const blob = await client.readAttachment(attachmentId);
  await shareFileBytes(new Uint8Array(await blob.arrayBuffer()), name, blob.type);
}

export { shareFileBytes } from "./share-file-bytes.js";
