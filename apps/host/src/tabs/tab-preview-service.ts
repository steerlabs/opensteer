import { createHash } from "node:crypto";
import type { BrowserSessionId } from "@opensteer/protocol";
import type { TabId, TabPreview, UserId } from "@opensteer/core";
import { checkedPagePreviewPrefix, type TabPreviewTarget } from "@opensteer/database";
import { browserTabPreviewLimits } from "@opensteer/protocol/browser";
import sharp from "sharp";
import {
  DiskTabPreviewBlobStore,
  tabPreviewBlobKey,
  type TabPreviewBlobStore,
} from "./tab-preview-store.js";

export const TAB_PREVIEW_MAX_WIDTH = browserTabPreviewLimits.width;
export const TAB_PREVIEW_MAX_HEIGHT = browserTabPreviewLimits.height;
export const TAB_PREVIEW_MAX_ASPECT = browserTabPreviewLimits.maxHeightRatio;
export const TAB_PREVIEW_MAX_BYTES = 64 * 1024;
export const TAB_PREVIEW_MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const TAB_PREVIEW_DEFAULT_THROTTLE_MS = 30_000;

export interface TabPreviewRepository {
  allowsPreview?(ownerId: UserId, tabId: TabId, target: TabPreviewTarget): Promise<boolean>;
  setPreview(
    ownerId: UserId,
    tabId: TabId,
    input: TabPreviewTarget & {
      readonly isCurrent?: () => boolean;
      readonly ref: string;
      readonly width: number;
      readonly height: number;
    },
  ): Promise<{ readonly updated: boolean; readonly previousRef: string | null }>;
  clearPreview(ownerId: UserId, tabId: TabId): Promise<string | null>;
  hasPreview(ownerId: UserId, tabId: TabId, ref: string): Promise<boolean>;
}

export interface TabPreviewPutInput extends TabPreviewTarget {
  readonly bytes: Uint8Array;
  /** The in-memory picture may leave the cache while the image is being processed. */
  readonly isCurrent?: () => boolean;
  /** Bypass the per-tab throttle (used for leave, sleep, and explicit user uploads). */
  readonly force?: boolean | undefined;
}

/**
 * Fast RIFF/WEBP header parser so producers that already emit canonical <=512px WebP skip sharp.
 * Returns null if the buffer is not valid WebP or dimensions cannot be parsed.
 */
export function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 30) return null;
  // "RIFF" .... "WEBP"
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  )
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);
  if (riffSize + 8 > bytes.byteLength) return null;

  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8X") {
    // Extended WebP: 24-bit width-1 at bytes 24..26, height-1 at bytes 27..29
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L") {
    // Lossless WebP: signature byte 0x2f at offset 20, then 14-bit width-1 & 14-bit height-1
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (b0 | ((b1 & 0x3f) << 8));
    const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 ") {
    // Lossy WebP: keyframe start code 9d 01 2a at bytes 23..25
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

function isCanonicalWebp(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 30 || bytes.byteLength > TAB_PREVIEW_MAX_BYTES) return null;
  const dims = parseWebpDimensions(bytes);
  if (!dims) return null;
  if (dims.width > TAB_PREVIEW_MAX_WIDTH || dims.height > TAB_PREVIEW_MAX_HEIGHT) return null;
  if (dims.height > Math.ceil(dims.width * TAB_PREVIEW_MAX_ASPECT)) return null;
  return dims;
}

function previewRefOf(ownerId: UserId, tabId: TabId, bytes: Uint8Array): string {
  return createHash("sha256")
    .update("tab-preview-v1\0")
    .update(ownerId)
    .update("\0")
    .update(tabId)
    .update("\0")
    .update(bytes)
    .digest("base64url")
    .slice(0, 32);
}

/**
 * First-class Host service for tab preview thumbnails across every tab kind (`page`, `window`,
 * `phone`, `app`).
 *
 * - Validate-fast path skips `sharp` when the producer already sends a canonical <=512px WebP.
 * - Non-canonical inputs (e.g. iOS JPEG or full-res frames) normalize on a dedicated 2-slot
 *   low-priority queue so thumbnails never compete with transcript media in `AssetService`.
 * - Suppression actively deletes stored previews and blocks capture while active (e.g. during
 *   password/passkey/card autofill or locked/protected screens).
 */
export class TabPreviewService {
  readonly #repository: TabPreviewRepository;
  readonly #blobs: TabPreviewBlobStore;
  readonly #now: () => number;
  readonly #throttleMs: number;
  readonly #isBoundDocumentCurrent:
    ((sessionId: BrowserSessionId, tabId: TabId, documentId: string) => boolean) | undefined;
  readonly #suppressed = new Set<string>();
  readonly #clearEpoch = new Map<string, number>();
  readonly #tabQueue = new Map<string, Promise<void>>();
  readonly #lastCapturedAt = new Map<string, number>();
  readonly #inFlight = new Set<string>();
  #activeTranscodes = 0;
  readonly #transcodeWaiters: (() => void)[] = [];

  constructor(options: {
    readonly repository: TabPreviewRepository;
    readonly dataDirectory?: string;
    readonly blobs?: TabPreviewBlobStore;
    readonly now?: () => number;
    readonly throttleMs?: number;
    readonly isBoundDocumentCurrent?: (
      sessionId: BrowserSessionId,
      tabId: TabId,
      documentId: string,
    ) => boolean;
  }) {
    this.#repository = options.repository;
    this.#blobs =
      options.blobs ??
      (() => {
        if (!options.dataDirectory)
          throw new Error("TabPreviewService requires either blobs or dataDirectory.");
        return new DiskTabPreviewBlobStore(options.dataDirectory);
      })();
    this.#now = options.now ?? Date.now;
    this.#throttleMs = options.throttleMs ?? TAB_PREVIEW_DEFAULT_THROTTLE_MS;
    this.#isBoundDocumentCurrent = options.isBoundDocumentCurrent;
  }

  #scopeKey(ownerId: UserId, tabId: TabId): string {
    return `${ownerId}\0${tabId}`;
  }

  #bumpClearEpoch(key: string): number {
    const next = (this.#clearEpoch.get(key) ?? 0) + 1;
    this.#clearEpoch.set(key, next);
    return next;
  }

  async #serializeTab<T>(key: string, run: () => Promise<T>): Promise<T> {
    const prev = this.#tabQueue.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => tail);
    this.#tabQueue.set(key, chained);
    await prev;
    try {
      return await run();
    } finally {
      release();
      if (this.#tabQueue.get(key) === chained) this.#tabQueue.delete(key);
    }
  }

  async #transcodeSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.#activeTranscodes >= 2)
      await new Promise<void>((resolve) => this.#transcodeWaiters.push(resolve));
    else this.#activeTranscodes++;
    try {
      return await run();
    } finally {
      const next = this.#transcodeWaiters.shift();
      if (next) next();
      else this.#activeTranscodes--;
    }
  }

  async #normalize(bytes: Uint8Array): Promise<{
    readonly bytes: Uint8Array;
    readonly width: number;
    readonly height: number;
  } | null> {
    if (bytes.byteLength < 12 || bytes.byteLength > TAB_PREVIEW_MAX_INPUT_BYTES) return null;
    const fast = isCanonicalWebp(bytes);
    if (fast) return { bytes, width: fast.width, height: fast.height };

    return this.#transcodeSlot(async () => {
      try {
        const image = sharp(bytes, { failOn: "error", limitInputPixels: 33_554_432 });
        const meta = await image.metadata();
        const sourceWidth = meta.width ?? 0;
        const sourceHeight = meta.height ?? 0;
        if (sourceWidth < 1 || sourceHeight < 1) return null;

        // A card and the expanding page use the same image. Keep the viewport intact
        // and let each client crop its grid. Bound full-document captures separately.
        const cropHeight = Math.round(sourceWidth * TAB_PREVIEW_MAX_ASPECT);
        if (cropHeight < sourceHeight) {
          image.extract({ left: 0, top: 0, width: sourceWidth, height: cropHeight });
        }
        image.resize({
          width: TAB_PREVIEW_MAX_WIDTH,
          height: TAB_PREVIEW_MAX_HEIGHT,
          fit: "inside",
          withoutEnlargement: true,
        });

        for (const quality of [60, 45, 32]) {
          const { data, info } = await image
            .clone()
            .webp({ quality, effort: 3 })
            .toBuffer({ resolveWithObject: true });
          if (data.byteLength <= TAB_PREVIEW_MAX_BYTES) {
            return { bytes: data, width: info.width, height: info.height };
          }
        }
        return null;
      } catch {
        return null;
      }
    });
  }

  async put(ownerId: UserId, tabId: TabId, input: TabPreviewPutInput): Promise<TabPreview | null> {
    const key = this.#scopeKey(ownerId, tabId);
    const epoch = this.#clearEpoch.get(key) ?? 0;
    const current = () =>
      !this.#suppressed.has(key) &&
      (this.#clearEpoch.get(key) ?? 0) === epoch &&
      (input.isCurrent?.() ?? true);
    if (!current()) return null;
    const now = this.#now();
    if (!input.force) {
      if (this.#inFlight.has(key)) return null;
      const last = this.#lastCapturedAt.get(key);
      if (last !== undefined && now - last < this.#throttleMs) return null;
    }

    this.#inFlight.add(key);
    try {
      const normalized = await this.#normalize(input.bytes);
      if (!normalized || !current()) return null;
      const hash = previewRefOf(ownerId, tabId, normalized.bytes);
      const ref = input.page ? checkedPagePreviewPrefix + hash : hash;

      // Serialize blob write, DB pointer commit, and previous-blob cleanup per tab so concurrent
      // uploads never delete a blob that another commit just pointed back to, and a clear/suppress
      // fences any capture that started before it.
      return await this.#serializeTab(key, async () => {
        if (!current()) return null;
        const isBoundDocumentCurrent =
          input.isBoundDocumentCurrent ??
          (this.#isBoundDocumentCurrent
            ? (sessionId: BrowserSessionId, documentId: string) =>
                this.#isBoundDocumentCurrent!(sessionId, tabId, documentId)
            : undefined);
        const target: TabPreviewTarget = {
          generation: input.generation,
          url: input.url,
          documentId: input.documentId,
          page: input.page,
          isBoundDocumentCurrent,
        };
        if (
          this.#repository.allowsPreview &&
          !(await this.#repository.allowsPreview(ownerId, tabId, target))
        ) {
          return null;
        }

        if (!current()) return null;
        await this.#blobs.put(ownerId, tabId, ref, normalized.bytes);
        if (!current()) {
          const stillReferenced = await this.#repository.hasPreview(ownerId, tabId, ref);
          if (!stillReferenced) await this.#blobs.delete(ownerId, tabId, ref);
          return null;
        }

        const result = await this.#repository.setPreview(ownerId, tabId, {
          ...target,
          isCurrent: current,
          ref,
          width: normalized.width,
          height: normalized.height,
        });

        if (!result.updated) {
          const stillReferenced = await this.#repository.hasPreview(ownerId, tabId, ref);
          if (!stillReferenced) await this.#blobs.delete(ownerId, tabId, ref);
          if (stillReferenced) {
            this.#lastCapturedAt.set(key, this.#now());
            return { ref, width: normalized.width, height: normalized.height };
          }
          return null;
        }

        this.#lastCapturedAt.set(key, this.#now());
        if (result.previousRef && result.previousRef !== ref) {
          await this.#blobs.delete(ownerId, tabId, result.previousRef);
        }
        return { ref, width: normalized.width, height: normalized.height };
      });
    } finally {
      this.#inFlight.delete(key);
    }
  }

  async get(ownerId: UserId, tabId: TabId, ref: string): Promise<Buffer | null> {
    const key = this.#scopeKey(ownerId, tabId);
    if (this.#suppressed.has(key)) return null;
    const epoch = this.#clearEpoch.get(key);
    const authorized = await this.#repository.hasPreview(ownerId, tabId, ref);
    if (!authorized) return null;
    const bytes = await this.#blobs.get(ownerId, tabId, ref, TAB_PREVIEW_MAX_BYTES);
    return this.#clearEpoch.get(key) === epoch ? bytes : null;
  }

  async clear(ownerId: UserId, tabId: TabId): Promise<void> {
    const key = this.#scopeKey(ownerId, tabId);
    this.#bumpClearEpoch(key);
    this.#lastCapturedAt.delete(key);
    await this.#serializeTab(key, async () => {
      const previous = await this.#repository.clearPreview(ownerId, tabId);
      if (previous) await this.#blobs.delete(ownerId, tabId, previous);
    });
  }

  async suppress(ownerId: UserId, tabId: TabId): Promise<void> {
    const key = this.#scopeKey(ownerId, tabId);
    this.#suppressed.add(key);
    await this.clear(ownerId, tabId);
  }

  unsuppress(ownerId: UserId, tabId: TabId): void {
    this.#suppressed.delete(this.#scopeKey(ownerId, tabId));
  }

  async deleteOwner(ownerId: UserId): Promise<void> {
    await this.#blobs.deleteOwner(ownerId);
    const prefix = `${ownerId}\0`;
    for (const key of this.#suppressed) if (key.startsWith(prefix)) this.#suppressed.delete(key);
    for (const key of this.#clearEpoch.keys())
      if (key.startsWith(prefix)) this.#clearEpoch.delete(key);
    for (const key of this.#lastCapturedAt.keys())
      if (key.startsWith(prefix)) this.#lastCapturedAt.delete(key);
  }

  async sweep(
    active: readonly { readonly ownerId: UserId; readonly tabId: TabId; readonly ref: string }[],
  ): Promise<number> {
    const valid = new Set(active.map((row) => tabPreviewBlobKey(row.ownerId, row.tabId, row.ref)));
    return this.#blobs.sweep(valid);
  }
}
