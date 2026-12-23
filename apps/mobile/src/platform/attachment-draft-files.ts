import {
  AttachmentMediaTypeSchema,
  attachmentMaxBytes,
  detectImageMediaType,
  DeploymentIdSchema,
  MessageIdSchema,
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

import type { LocalAttachmentDraftScope } from "./attachment-draft-scope.js";

export type {
  HeldAttachmentDraftScope,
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

const copiesFolder = "attachment-drafts";

/**
 * Where a private copy is now, from the address it was saved with. iOS moves an app's documents
 * when the app is updated, so of a saved address only the part inside the copies' own folder still
 * holds: the Home, the person, what the file was for, and its name. What is opened there is still
 * held to its own scope (`scopedChatDraftFile`).
 */
export function currentCopy(saved: string): string {
  const inside = saved.lastIndexOf(`/${copiesFolder}/`);
  if (inside === -1) return saved;
  return `${new Directory(Paths.document).uri.replace(/\/+$/u, "")}${saved.slice(inside)}`;
}

function userDraftDirectory(scope: { readonly deploymentId: string; readonly userId: string }) {
  return new Directory(
    Paths.document,
    copiesFolder,
    DeploymentIdSchema.parse(scope.deploymentId),
    UserIdSchema.parse(scope.userId),
  );
}

function draftDirectory(scope: LocalAttachmentDraftScope): Directory {
  return new Directory(userDraftDirectory(scope), draftLeaf(scope));
}

const heldLeaf = /^(?:answer|edit)-(.+)$/u;

/**
 * Deletes this person's copies for answers and edits that are no longer open. Those files live
 * only while the app holds what they are for, so after a restart, or once it closed elsewhere,
 * nothing else would ever remove them.
 */
export function removeHeldDraftFiles(
  scope: { readonly deploymentId: string; readonly userId: string },
  keep: ReadonlySet<string>,
): void {
  const directory = userDraftDirectory(scope);
  if (!directory.exists) return;
  for (const entry of directory.list()) {
    const held = entry instanceof Directory ? heldLeaf.exec(entry.name)?.[1] : undefined;
    if (held === undefined || keep.has(held)) continue;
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
      return `answer-${RequestIdSchema.parse(scope.requestId)}`;
    case "edit":
      return `edit-${MessageIdSchema.parse(scope.messageId)}`;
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

/** The most of a name the Home stores, less room for the `.jpg` a HEIC photo gets. */
const nameMaxBytes = 255 - 4;

/** The name another app gave a file, as the Home stores one: its start and its extension. */
function storableName(given: string): string {
  const name = given.replace(/[\p{Cc}/\\]+/gu, "-").trim();
  if (/^\.{0,2}$/u.test(name)) return "File";
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
  if (bytes(name) <= nameMaxBytes) return name;
  const extension = /\.[^.\s]{1,16}$/u.exec(name)?.[0] ?? "";
  let room = nameMaxBytes - bytes(extension);
  let stem = "";
  for (const character of name) {
    room -= bytes(character);
    if (room < 0) break;
    stem += character;
  }
  return `${stem.trim()}${extension}`;
}

/** A type another app gave a file, without what may follow it, as in `text/plain; charset=utf-8`. */
function storableMediaType(given: string): string {
  const type = AttachmentMediaTypeSchema.safeParse(given.split(";")[0]!.trim().toLowerCase());
  return type.success ? type.data : "application/octet-stream";
}

async function copyToPrivateDraft(
  source: Omit<AttachmentSource, "temporary">,
  scope: LocalAttachmentDraftScope,
): Promise<PickedAttachmentSource> {
  const mediaType = storableMediaType(source.mediaType);
  const name = storableName(source.name);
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
    mediaType: file.mimeType ?? "",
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
    mediaType: asset.mimeType ?? "",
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
