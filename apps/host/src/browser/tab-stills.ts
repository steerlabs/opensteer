import { randomUUID } from "node:crypto";
import type { UserId } from "@opensteer/core";
import type { TabPreviewTarget, TabRecord } from "@opensteer/database";
import sharp from "sharp";
import { TAB_PREVIEW_MAX_WIDTH } from "../tabs/tab-preview-service.js";

/** A native display poster or a runtime-checked web preview. */
export type TabPictureSource =
  | { readonly kind: "poster"; readonly data: Uint8Array }
  | { readonly kind: "preview"; readonly base64: string };

/** A tab's still as the person's own app reads it: small, and named so it is fetched once. */
export interface TabStill {
  readonly revision: string;
  readonly image: string;
  readonly width: number;
  readonly height: number;
}

interface PictureTarget extends TabPreviewTarget {
  readonly ownerId: UserId;
  /** Keep the binding for reads, even when the picture cannot leave memory. */
  readonly memoryOnly?: boolean;
}

interface Entry {
  readonly documentId: string;
  readonly source: TabPictureSource;
  readonly bytes: number;
  readonly revision: string;
  readonly target: PictureTarget | undefined;
  /** The still, made on its first read and kept until a newer picture replaces the entry. */
  still: Promise<TabStill | null> | null;
}

/** Share a small capture budget across all grids connected to this Home. */
const maxCaptures = 4;
/** Pictures kept across every tab of this Home; the least recently carried go first. */
const keptBytes = 24 * 1024 * 1024;

export interface TabStillsClearOptions {
  /** A single-page application can change its URL without changing the document ID. */
  readonly url?: string | undefined;
  /** Also clear any persisted preview on disk/DB (e.g. tab closed or screen became protected). */
  readonly persist?: boolean;
  /** Mark the tab suppressed until the producer leaves the protected state. */
  readonly protect?: boolean;
}

export interface TabStillsHooks {
  readonly onKeep?: (
    tabId: string,
    source: TabPictureSource,
    target: PictureTarget,
    isCurrent: () => boolean,
  ) => Promise<void> | void;
  readonly onClear?: (
    tabId: string,
    ownerId?: UserId,
    options?: { readonly protect?: boolean },
  ) => Promise<void> | void;
  readonly onUnsuppress?: (tabId: string, ownerId?: UserId) => void;
}

/** The last picture of each document, shared by all its cards without a stream per tab. */
export class TabStills {
  readonly #entries = new Map<string, Entry>();
  readonly #fills = new Map<
    string,
    { documentId: string; url: string; current: () => boolean; done: Promise<void> }
  >();
  #captures = 0;
  readonly #protected = new Set<string>();
  readonly #saving = new Set<Promise<void>>();
  readonly #boot = randomUUID();
  readonly #hooks: TabStillsHooks | undefined;
  #bytes = 0;
  #count = 0;

  constructor(hooks?: TabStillsHooks) {
    this.#hooks = hooks;
  }

  /** Last-viewer refreshes and card reads share one bounded capture for the same page. */
  async fill(
    tabId: string,
    documentId: string,
    target: PictureTarget & { page: NonNullable<PictureTarget["page"]> },
    capture: () => Promise<string | null>,
    current: () => boolean,
  ): Promise<void> {
    if (this.#protected.has(tabId)) return;
    const pending = this.#fills.get(tabId);
    const { url } = target.page;
    // A replacement session or layout can reuse the same URL and document ID.
    if (pending?.documentId === documentId && pending.url === url && pending.current())
      return pending.done;
    this.#fills.delete(tabId);
    if (this.#captures >= maxCaptures) return;
    this.#captures++;
    const eligible = (): boolean => this.#fills.get(tabId)?.done === done && current();
    const done: Promise<void> = Promise.resolve()
      .then(() => (eligible() ? capture() : null))
      .then((base64) => {
        if (base64 && eligible())
          this.#keep(tabId, documentId, { kind: "preview", base64 }, target);
      })
      .catch(() => undefined)
      .finally(() => {
        this.#captures--;
        if (this.#fills.get(tabId)?.done === done) this.#fills.delete(tabId);
      });
    this.#fills.set(tabId, { documentId, url, current, done });
    return done;
  }

  /** Only native displays can supply their own poster pixels. */
  keep(
    tabId: string,
    documentId: string,
    source: Extract<TabPictureSource, { kind: "poster" }>,
    target?: PictureTarget & { page?: never },
  ): void {
    this.#keep(tabId, documentId, source, target);
  }

  #keep(tabId: string, documentId: string, source: TabPictureSource, target?: PictureTarget): void {
    if (this.#protected.has(tabId)) return;
    const bytes = source.kind === "poster" ? source.data.byteLength : source.base64.length;
    if (bytes > keptBytes) return;
    this.#fills.delete(tabId);
    this.#forget(tabId);
    this.#count += 1;
    const entry: Entry = {
      bytes,
      documentId,
      revision: `${this.#boot}:${this.#count}`,
      target,
      source,
      still: null,
    };
    this.#entries.set(tabId, entry);
    this.#bytes += bytes;
    for (const oldest of this.#entries.keys()) {
      if (this.#bytes <= keptBytes) break;
      this.#forget(oldest);
    }
    if (!target || target.memoryOnly || !this.#hooks?.onKeep) return;
    this.#track(
      this.#hooks.onKeep(tabId, source, target, () => this.#entries.get(tabId) === entry),
    );
  }

  #track(operation: Promise<void> | void): void {
    if (!operation) return;
    // A failed best-effort write must not interrupt the media path.
    const saving = operation.catch(() => undefined);
    this.#saving.add(saving);
    void saving.finally(() => this.#saving.delete(saving));
  }

  /** Drain outstanding page previews before the Host closes its database. */
  async flush(): Promise<void> {
    await Promise.all(this.#saving);
  }

  /** The tab now shows `documentId`, or is gone (null): a picture of another document is dropped. */
  settle(
    tabId: string,
    documentId: string | null,
    ownerId?: UserId,
    options?: TabStillsClearOptions,
  ): void {
    const pending = this.#fills.get(tabId);
    const changed = (id: string, url?: string) =>
      id !== documentId || (options?.url !== undefined && options.url !== url);
    if (pending && changed(pending.documentId, pending.url)) this.#fills.delete(tabId);
    const entry = this.#entries.get(tabId);
    if (entry && changed(entry.documentId, entry.target?.page?.url)) this.#forget(tabId);
    if (documentId === null && options?.persist === true) {
      if (options.protect) this.#protected.add(tabId);
      this.#track(this.#hooks?.onClear?.(tabId, ownerId, { protect: options.protect === true }));
    }
  }

  /** Re-enable persisted preview capture after a tab leaves a protected state. */
  unsuppress(tabId: string, ownerId?: UserId): void {
    if (!this.#protected.delete(tabId)) return;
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
    page?: Pick<TabRecord, "ownerId" | "pageBinding" | "generation" | "url">,
  ): Promise<TabStill | "unchanged" | null> {
    const entry = this.#entries.get(tabId);
    if (!entry || (documentId !== undefined && entry.documentId !== documentId)) return null;
    // During a connection gap there may be no broker to supply a document ID. Only this
    // binding can reuse its cached picture, even if a replacement happens to reuse the ID.
    if (
      page &&
      (entry.target?.ownerId !== page.ownerId ||
        entry.target.page?.sessionId !== page.pageBinding?.sessionId ||
        entry.target.page?.url !== page.url ||
        (entry.target.generation !== undefined && entry.target.generation !== page.generation))
    )
      return null;
    if (entry.revision === have) return "unchanged";
    entry.still ??= encode(entry).catch(() => null);
    const still = await entry.still;
    // A picture that cannot be read is no picture: the next one carried replaces it.
    const current = this.#entries.get(tabId);
    if (current !== entry) return null;
    if (still === null) this.#forget(tabId);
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
    .resize({ width: TAB_PREVIEW_MAX_WIDTH, withoutEnlargement: true })
    .jpeg({ quality: 60 })
    .toBuffer({ resolveWithObject: true });
  return {
    height: info.height,
    image: `data:image/jpeg;base64,${data.toString("base64")}`,
    revision: entry.revision,
    width: info.width,
  };
}
