import {
  attachmentMaxBytes,
  detectImageMediaType,
  DeploymentIdSchema,
  MessageIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  UserIdSchema,
} from "@opensteer/core";
import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { shareFileBytes } from "./share-file-bytes.js";
import type { HostClient } from "@opensteer/client/host";
import { discardPastedImage } from "../../modules/composer-editor/files.js";

export { discardPastedImage };

import type { LocalAttachmentDraftScope } from "./attachment-draft-scope.js";

export type {
  HeldAttachmentDraftScope,
  AttachmentDraftScope,
  FirstMessageAttachmentDraftScope,
  LocalAttachmentDraftScope,
} from "./attachment-draft-scope.js";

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

async function copyToPrivateDraft(
  sourceUri: string,
  metadata: { readonly name: string; readonly mediaType: string },
  scope: LocalAttachmentDraftScope,
): Promise<PickedAttachmentSource> {
  const directory = draftDirectory(scope);
  directory.create({ idempotent: true, intermediates: true });
  const source = new File(sourceUri);
  if (!source.exists || source.size > attachmentMaxBytes) {
    throw new Error("Choose an available file smaller than 25 MB.");
  }
  const file = new File(directory, `${randomUUID()}.draft`);
  await source.copy(file);
  if (!file.exists || file.size !== source.size || file.size > attachmentMaxBytes) {
    if (file.exists) file.delete();
    throw new Error("The selected file changed while it was being copied. Pick it again.");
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
    (!detected && /^image\/hei[cf]$/iu.test(metadata.mediaType))
  ) {
    file.delete();
    throw new Error(
      `${metadata.name} is a HEIC photo, which this app cannot convert yet. Export it as JPEG and attach that instead.`,
    );
  }
  return {
    file,
    localUri: file.uri,
    mediaType: detected ?? metadata.mediaType,
    name: metadata.name,
    sizeBytes: file.size,
  };
}

/** The system Files picker can hand out short-lived URIs; copy before reservation/upload. */
export async function pickChatFile(
  scope: LocalAttachmentDraftScope,
): Promise<PickedAttachmentSource | null> {
  const picked = await File.pickFileAsync();
  if (picked.canceled) return null;
  const file = picked.result;
  return copyToPrivateDraft(
    file.uri,
    {
      name: file.name,
      mediaType: file.type && file.type.includes("/") ? file.type : "application/octet-stream",
    },
    scope,
  );
}

/** Keep image selection in native Photos while preserving the exact selected bytes. */
export async function pickChatPhoto(
  scope: LocalAttachmentDraftScope,
): Promise<PickedAttachmentSource | null> {
  const picked = await ImagePicker.launchImageLibraryAsync({
    allowsEditing: false,
    allowsMultipleSelection: false,
    base64: false,
    exif: false,
    mediaTypes: ["images"],
    preferredAssetRepresentationMode:
      ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    quality: 1,
  });
  if (picked.canceled || picked.assets.length === 0) return null;
  const asset = picked.assets[0];
  if (!asset) return null;
  if (!asset.mimeType?.startsWith("image/")) {
    throw new Error("The photo format could not be identified. Choose a PNG, JPEG, or WebP image.");
  }
  return copyToPrivateDraft(
    asset.uri,
    {
      name: asset.fileName ?? `photo-${randomUUID()}`,
      mediaType: asset.mimeType,
    },
    scope,
  );
}

/** A pasted image arrives as a temporary file; it is moved into the draft's private storage. */
export async function importPastedImage(
  scope: LocalAttachmentDraftScope,
  image: { readonly uri: string; readonly mediaType: string; readonly name: string },
): Promise<PickedAttachmentSource> {
  try {
    return await copyToPrivateDraft(image.uri, image, scope);
  } finally {
    discardPastedImage(image.uri);
  }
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
