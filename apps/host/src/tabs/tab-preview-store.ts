import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { archivedTreeDeletions } from "../transfer/archived-tree-deletions.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { TabId, UserId } from "@opensteer/core";
import { noFollowFlag, readBounded } from "@opensteer/shared/privateFiles";

const safeSegment = /^[A-Za-z0-9_-]{1,128}$/u;

export function tabPreviewBlobKey(ownerId: UserId, tabId: TabId, ref: string): string {
  return `${ownerId}/${tabId}-${ref}`;
}

/**
 * Storage boundary for normalized tab preview thumbnails.
 *
 * Local disk is the default implementation (`DiskTabPreviewBlobStore`); keeping the boundary
 * minimal lets a cloud Host swap in object storage without touching TabPreviewService or routes.
 */
export interface TabPreviewBlobStore {
  put(ownerId: UserId, tabId: TabId, ref: string, bytes: Uint8Array): Promise<void>;
  get(ownerId: UserId, tabId: TabId, ref: string, maxBytes: number): Promise<Buffer | null>;
  delete(ownerId: UserId, tabId: TabId, ref: string): Promise<void>;
  deleteOwner(ownerId: UserId): Promise<void>;
  sweep(validKeys: ReadonlySet<string>): Promise<number>;
}

function assertSafe(value: string, label: string): string {
  if (!safeSegment.test(value)) throw new Error(`Invalid tab preview ${label}.`);
  return value;
}

export class DiskTabPreviewBlobStore implements TabPreviewBlobStore {
  readonly #root: string;

  constructor(dataDirectory: string) {
    this.#root = path.join(dataDirectory, "media-blobs");
  }

  #ownerDir(ownerId: UserId): string {
    return path.join(this.#root, assertSafe(ownerId, "owner"), "tab-previews");
  }

  #filePath(ownerId: UserId, tabId: TabId, ref: string): string {
    const dir = this.#ownerDir(ownerId);
    const name = `${assertSafe(tabId, "tab")}-${assertSafe(ref, "ref")}.webp`;
    return path.join(dir, name);
  }

  async put(ownerId: UserId, tabId: TabId, ref: string, bytes: Uint8Array): Promise<void> {
    const dir = this.#ownerDir(ownerId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const destination = this.#filePath(ownerId, tabId, ref);
    const temp = path.join(dir, `.tmp-${randomUUID()}`);
    const handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag(),
      0o600,
    );
    try {
      await handle.writeFile(bytes);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(temp, destination);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  async get(ownerId: UserId, tabId: TabId, ref: string, maxBytes: number): Promise<Buffer | null> {
    const file = this.#filePath(ownerId, tabId, ref);
    try {
      const handle = await open(file, constants.O_RDONLY | noFollowFlag());
      try {
        return await readBounded(handle, maxBytes, () => new Error("Tab preview exceeds cap."));
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return null;
    }
  }

  async delete(ownerId: UserId, tabId: TabId, ref: string): Promise<void> {
    await archivedTreeDeletions
      .delete(() => unlink(this.#filePath(ownerId, tabId, ref)))
      .catch(() => undefined);
  }

  async deleteOwner(ownerId: UserId): Promise<void> {
    await archivedTreeDeletions
      .delete(() => rm(this.#ownerDir(ownerId), { recursive: true, force: true }))
      .catch(() => undefined);
  }

  async sweep(validKeys: ReadonlySet<string>): Promise<number> {
    let removed = 0;
    const owners = await readdir(this.#root, { withFileTypes: true }).catch(() => []);
    for (const ownerEntry of owners) {
      if (!ownerEntry.isDirectory() || !safeSegment.test(ownerEntry.name)) continue;
      const previewDir = path.join(this.#root, ownerEntry.name, "tab-previews");
      const files = await readdir(previewDir, { withFileTypes: true }).catch(() => []);
      for (const file of files) {
        if (!file.isFile()) continue;
        if (file.name.startsWith(".tmp-")) {
          await unlink(path.join(previewDir, file.name)).catch(() => undefined);
          removed++;
          continue;
        }
        if (!file.name.endsWith(".webp")) continue;
        const stem = file.name.slice(0, -5);
        const key = `${ownerEntry.name}/${stem}`;
        if (!validKeys.has(key)) {
          await archivedTreeDeletions
            .delete(() => unlink(path.join(previewDir, file.name)))
            .catch(() => undefined);
          removed++;
        }
      }
    }
    return removed;
  }
}
