import { randomUUID } from "node:crypto";
import type { UserId } from "@opensteer/core";
import sharp from "sharp";

/**
 * A picture of a tab that passed through the Home for another reason: the poster a media stream
 * sends for its viewers, or what an agent looked at. It is kept as it arrived, never copied or
 * re-encoded until someone asks for its still.
 */
export type TabPictureSource =
  | { readonly kind: "poster"; readonly data: Uint8Array }
  | { readonly kind: "capture"; readonly base64: string };

/** A tab's still as the person's own app reads it: small, and named so it is fetched once. */
export interface TabStill {
  readonly revision: string;
  readonly image: string;
  readonly width: number;
  readonly height: number;
}

interface Entry {
  readonly documentId: string;
  readonly source: TabPictureSource;
  readonly bytes: number;
  readonly revision: string;
  /** The still, made on its first read and kept until a newer picture replaces the entry. */
  still: Promise<TabStill | null> | null;
}

/** How wide a still is: a grid card on a phone's densest screen, and no wider. */
const stillWidth = 512;
/** Pictures kept across every tab of this Home; the least recently carried go first. */
const keptBytes = 24 * 1024 * 1024;

/**
 * The last picture of each tab this Home already carried, held in memory only, so the person's
 * own app can show a grid of their tabs without a stream per tab.
 *
 * Nothing is captured for it and no tab is woken or marked used by it: a tab nobody has
 * watched and no agent has looked at has no still. A picture belongs to one document, so a tab
 * that navigates loses its still until it is seen again; a closed tab's is dropped. Keeping a
 * picture is a Map write on the poster path and no more.
 */
export interface TabStillsClearOptions {
  /** Also clear any persisted preview on disk/DB (e.g. tab closed or screen became protected). */
  readonly persist?: boolean;
  /** Mark the tab suppressed until the producer leaves the protected state. */
  readonly protect?: boolean;
}

export interface TabStillsHooks {
  readonly onKeep?: (
    tabId: string,
    source: TabPictureSource,
    meta?: { readonly ownerId?: UserId; readonly generation?: number },
  ) => void;
  readonly onClear?: (
    tabId: string,
    ownerId?: UserId,
    options?: { readonly protect?: boolean },
  ) => void;
  readonly onUnsuppress?: (tabId: string, ownerId?: UserId) => void;
}

export class TabStills {
  readonly #entries = new Map<string, Entry>();
  readonly #boot = randomUUID();
  readonly #hooks: TabStillsHooks | undefined;
  #bytes = 0;
  #count = 0;

  constructor(hooks?: TabStillsHooks) {
    this.#hooks = hooks;
  }

  keep(
    tabId: string,
    documentId: string,
    source: TabPictureSource,
    meta?: { readonly ownerId?: UserId; readonly generation?: number },
  ): void {
    const bytes = source.kind === "poster" ? source.data.byteLength : source.base64.length;
    if (bytes > keptBytes) return;
    this.#forget(tabId);
    this.#count += 1;
    this.#entries.set(tabId, {
      bytes,
      documentId,
      revision: `${this.#boot}:${this.#count}`,
      source,
      still: null,
    });
    this.#bytes += bytes;
    for (const oldest of this.#entries.keys()) {
      if (this.#bytes <= keptBytes) break;
      this.#forget(oldest);
    }
    this.#hooks?.onKeep?.(tabId, source, meta);
  }

  /** The tab now shows `documentId`, or is gone (null): a picture of another document is dropped. */
  settle(
    tabId: string,
    documentId: string | null,
    ownerId?: UserId,
    options?: TabStillsClearOptions,
  ): void {
    const entry = this.#entries.get(tabId);
    if (entry && entry.documentId !== documentId) this.#forget(tabId);
    if (documentId === null && options?.persist === true) {
      this.#hooks?.onClear?.(tabId, ownerId, { protect: options.protect === true });
    }
  }

  /** Re-enable persisted preview capture after a tab leaves a protected state. */
  unsuppress(tabId: string, ownerId?: UserId): void {
    this.#hooks?.onUnsuppress?.(tabId, ownerId);
  }

  /**
   * The tab's still, null where there is none, or `"unchanged"` where the reader already holds
   * this revision.
   */
  async read(
    tabId: string,
    have: string | undefined,
    documentId?: string,
  ): Promise<TabStill | "unchanged" | null> {
    const entry = this.#entries.get(tabId);
    if (!entry || (documentId !== undefined && entry.documentId !== documentId)) return null;
    if (entry.revision === have) return "unchanged";
    entry.still ??= encode(entry).catch(() => null);
    const still = await entry.still;
    // A picture that cannot be read is no picture: the next one carried replaces it.
    const current = this.#entries.get(tabId);
    if (documentId !== undefined && current !== entry) return null;
    if (still === null && current === entry) this.#forget(tabId);
    return still;
  }

  #forget(tabId: string): void {
    const entry = this.#entries.get(tabId);
    if (!entry) return;
    this.#entries.delete(tabId);
    this.#bytes -= entry.bytes;
  }
}

async function encode(entry: Entry): Promise<TabStill> {
  const input =
    entry.source.kind === "poster"
      ? Buffer.from(
          entry.source.data.buffer,
          entry.source.data.byteOffset,
          entry.source.data.byteLength,
        )
      : Buffer.from(entry.source.base64, "base64");
  const { data, info } = await sharp(input)
    .resize({ width: stillWidth, withoutEnlargement: true })
    .jpeg({ quality: 60 })
    .toBuffer({ resolveWithObject: true });
  return {
    height: info.height,
    image: `data:image/jpeg;base64,${data.toString("base64")}`,
    revision: entry.revision,
    width: info.width,
  };
}
