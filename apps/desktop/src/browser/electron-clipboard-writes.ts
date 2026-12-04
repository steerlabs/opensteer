import { createHash } from "node:crypto";
import type {
  BrowserPage,
  EngineClipboardItem,
  PageClipboardWriteScope,
  PageClipboardWriter,
} from "@opensteer/browser-runtime-core";
import { editingClipboardMaxBytes } from "@opensteer/protocol/editing";

export interface ElectronClipboardPort {
  read(): Promise<
    readonly {
      readonly types: readonly string[];
      getType(type: "text/plain" | "text/html"): Promise<unknown>;
    }[]
  >;
}

export interface ElectronPageClipboardIdentity {
  readonly id: number;
  readonly origin: string | null;
}

/** A trusted `copy` event, as the page's isolated preload world saw it after the page's own listeners. */
export interface TrustedCopyPayload {
  readonly defaultPrevented: boolean;
  /** The browser's copy: the selection. The page's own (`defaultPrevented`): its `text/plain`. */
  readonly text?: string | undefined;
  /** The page's own `text/html`, only when it wrote its own data (`defaultPrevented`). */
  readonly html?: string | undefined;
}

export interface ElectronClipboardWritesOptions {
  readonly webContentsInfo: (page: BrowserPage) => ElectronPageClipboardIdentity | null;
  readonly clipboard?: ElectronClipboardPort;
  readonly windowMs?: number;
  readonly probeDelaysMs?: readonly number[];
  readonly sameDigestSettleMs?: number;
}

interface ClipboardSnapshot {
  readonly digest: string | null;
  readonly items: readonly EngineClipboardItem[];
}

interface LastPublishedWrite {
  readonly digest: string;
  readonly webContentsId: number;
  readonly origin: string;
  readonly owner: string;
}

interface ActiveScope {
  readonly page: BrowserPage;
  readonly webContentsId: number;
  readonly origin: string | null;
  readonly owner: string;
  /** The machine clipboard just before the page's own write was granted; null until it asks. */
  beforeDigest: string | null;
  readonly publish: (items: readonly EngineClipboardItem[]) => Promise<void>;
  readonly windowTimer: ReturnType<typeof setTimeout>;
  valid: boolean;
  probing: boolean;
  probeAgain: boolean;
  probeTimer: ReturnType<typeof setTimeout> | null;
  wakeProbe: (() => void) | null;
}

const supportedMimeTypes = ["text/plain", "text/html"] as const;
/** Chromium's transient user activation: how long a person's gesture lets a page write. */
const defaultWindowMs = 5_000;
const defaultProbeDelaysMs = [5, 15, 40, 80] as const;
const defaultSameDigestSettleMs = 55;
const textEncoder = new TextEncoder();

function isBlobLike(
  value: unknown,
): value is { readonly size: number; arrayBuffer(): Promise<ArrayBuffer> } {
  return (
    typeof value === "object" &&
    value !== null &&
    "size" in value &&
    typeof value.size === "number" &&
    "arrayBuffer" in value &&
    typeof value.arrayBuffer === "function"
  );
}

function digestItems(items: readonly EngineClipboardItem[]): string {
  const hash = createHash("sha256");
  for (const entry of items) {
    hash.update(entry.type);
    hash.update("\0");
    hash.update(String(entry.bytes.byteLength));
    hash.update("\0");
    hash.update(entry.bytes);
  }
  return hash.digest("hex");
}

async function defaultElectronClipboard(): Promise<ElectronClipboardPort | null> {
  const electron = await import("electron");
  return typeof electron.clipboard?.read === "function" ? electron.clipboard : null;
}

/**
 * Observes page-initiated clipboard writes (Copy buttons and `execCommand('copy')`)
 * on Electron without ever clearing or overwriting the machine clipboard.
 *
 * Security and cost invariants:
 * - A remote person's click, Enter or Space only opens a scope: nothing reads the machine
 *   clipboard then, during local browsing, or for any page that writes nothing.
 * - A trusted `copy` event (`document.execCommand('copy')`, the browser's own Copy) is observed
 *   in the page's isolated preload world after the page's own listeners: its selection, or the
 *   page's own `clipboardData`, is published as it is, never read back from the machine
 *   clipboard. Synthetic `copy` events (`isTrusted === false`) are dropped in preload.
 * - Only a page's own `navigator.clipboard.write()` / `writeText()` reads the machine clipboard:
 *   `prepareWriteRequest()` snapshots it immediately before `setPermissionRequestHandler` calls
 *   `callback(true)`, so an earlier copy in another Mac app is already `beforeDigest` and is
 *   never published; only a change after the grant is.
 * - Repeated identical writes are only re-published when the exact same
 *   `(webContentsId, origin, owner)` previously published that exact digest.
 */
export class ElectronClipboardWrites implements PageClipboardWriter {
  readonly #webContentsInfo: (page: BrowserPage) => ElectronPageClipboardIdentity | null;
  readonly #clipboard: ElectronClipboardPort | undefined;
  readonly #windowMs: number;
  readonly #probeDelaysMs: readonly number[];
  readonly #sameDigestSettleMs: number;
  #active: ActiveScope | null = null;
  #lastPublished: LastPublishedWrite | null = null;
  #closed = false;

  constructor(options: ElectronClipboardWritesOptions) {
    this.#webContentsInfo = options.webContentsInfo;
    this.#clipboard = options.clipboard;
    this.#windowMs = options.windowMs ?? defaultWindowMs;
    this.#probeDelaysMs = options.probeDelaysMs ?? defaultProbeDelaysMs;
    this.#sameDigestSettleMs = options.sameDigestSettleMs ?? defaultSameDigestSettleMs;
  }

  async begin(
    page: BrowserPage,
    owner: string,
    publish: (items: readonly EngineClipboardItem[]) => Promise<void>,
  ): Promise<PageClipboardWriteScope> {
    this.#endActive();
    const info = this.#closed || page.isClosed() ? null : this.#webContentsInfo(page);
    if (info === null) {
      return { invalidate: () => undefined, finish: async () => undefined };
    }
    const scope: ActiveScope = {
      page,
      webContentsId: info.id,
      origin: info.origin,
      owner,
      beforeDigest: null,
      publish,
      windowTimer: setTimeout(() => {
        if (this.#active === scope) this.#endActive();
      }, this.#windowMs),
      valid: true,
      probing: false,
      probeAgain: false,
      probeTimer: null,
      wakeProbe: null,
    };
    scope.windowTimer.unref?.();
    this.#active = scope;
    return {
      invalidate: () => {
        if (this.#active === scope) this.#endActive();
        else this.#disposeScope(scope);
      },
      finish: async () => {
        if (this.#active === scope) this.#endActive();
        else this.#disposeScope(scope);
      },
    };
  }

  /**
   * Called from `session.setPermissionRequestHandler` right before granting
   * `clipboard-sanitized-write`. Returns `undefined` synchronously when no
   * remote scope is active so local browsing incurs zero async work.
   */
  prepareWriteRequest(webContentsId: number): Promise<() => void> | undefined {
    const scope = this.#active;
    if (!scope || !scope.valid || scope.webContentsId !== webContentsId) return undefined;
    return (async () => {
      if (!scope.valid || this.#active !== scope || !this.#matchesOrigin(scope)) {
        return () => undefined;
      }
      const fresh = await this.#readSnapshot();
      if (!scope.valid || this.#active !== scope || !this.#matchesOrigin(scope)) {
        return () => undefined;
      }
      scope.beforeDigest = fresh.digest;
      return () => {
        if (!scope.valid || this.#active !== scope || !this.#matchesOrigin(scope)) return;
        this.#startProbing(scope);
      };
    })();
  }

  /**
   * Called from the isolated preload world only for trusted (`event.isTrusted`) `copy` events:
   * what the copy wrote, as the page made it, is published as it is.
   */
  notifyTrustedCopy(webContentsId: number, payload: TrustedCopyPayload): void {
    const scope = this.#active;
    if (!scope || !scope.valid || scope.webContentsId !== webContentsId) return;
    if (!this.#matchesOrigin(scope)) return;
    const items: EngineClipboardItem[] = [];
    if (typeof payload.text === "string" && payload.text.length > 0)
      items.push({ type: "text/plain", bytes: textEncoder.encode(payload.text) });
    // Only the page's own data carries HTML; the browser's copy of a selection is its text.
    if (payload.defaultPrevented && typeof payload.html === "string" && payload.html.length > 0)
      items.push({ type: "text/html", bytes: textEncoder.encode(payload.html) });
    // A page that cancelled the copy and set nothing wrote nothing.
    if (!items.length) return;
    if (items.reduce((total, item) => total + item.bytes.byteLength, 0) > editingClipboardMaxBytes)
      return;
    this.#recordPublished(scope, digestItems(items));
    this.#endActive();
    void scope.publish(items).catch(() => undefined);
  }

  close(): void {
    this.#closed = true;
    this.#endActive();
  }

  #matchesOrigin(scope: ActiveScope): boolean {
    const current = this.#webContentsInfo(scope.page);
    return (
      current !== null && current.id === scope.webContentsId && current.origin === scope.origin
    );
  }

  #recordPublished(scope: ActiveScope, digest: string): void {
    if (scope.origin === null) {
      this.#lastPublished = null;
      return;
    }
    this.#lastPublished = {
      digest,
      webContentsId: scope.webContentsId,
      origin: scope.origin,
      owner: scope.owner,
    };
  }

  #startProbing(scope: ActiveScope): void {
    if (scope.probing) {
      scope.probeAgain = true;
      return;
    }
    scope.probing = true;
    void this.#runProbes(scope).catch(() => undefined);
  }

  async #runProbes(scope: ActiveScope): Promise<void> {
    try {
      do {
        scope.probeAgain = false;
        let elapsed = 0;
        for (const delay of this.#probeDelaysMs) {
          if (!scope.valid || this.#active !== scope) return;
          await this.#wait(scope, delay);
          elapsed += delay;
          if (!scope.valid || this.#active !== scope || !this.#matchesOrigin(scope)) return;
          const current = await this.#readSnapshot();
          if (!scope.valid || this.#active !== scope || !this.#matchesOrigin(scope)) return;
          if (current.digest === null || !current.items.length) continue;
          const changed = current.digest !== scope.beforeDigest;
          const repeatedOwnWrite =
            !changed &&
            scope.beforeDigest !== null &&
            scope.origin !== null &&
            this.#lastPublished !== null &&
            this.#lastPublished.digest === scope.beforeDigest &&
            this.#lastPublished.webContentsId === scope.webContentsId &&
            this.#lastPublished.origin === scope.origin &&
            this.#lastPublished.owner === scope.owner &&
            elapsed >= this.#sameDigestSettleMs;
          if (changed || repeatedOwnWrite) {
            this.#recordPublished(scope, current.digest);
            this.#endActive();
            await scope.publish(current.items).catch(() => undefined);
            return;
          }
        }
      } while (scope.probeAgain && scope.valid && this.#active === scope);
    } finally {
      scope.probing = false;
    }
  }

  #wait(scope: ActiveScope, ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        if (scope.probeTimer) {
          clearTimeout(scope.probeTimer);
          scope.probeTimer = null;
        }
        scope.wakeProbe = null;
        resolve();
      };
      scope.wakeProbe = done;
      scope.probeTimer = setTimeout(done, ms);
      scope.probeTimer.unref?.();
    });
  }

  #endActive(): void {
    const active = this.#active;
    if (!active) return;
    this.#active = null;
    this.#disposeScope(active);
  }

  #disposeScope(scope: ActiveScope): void {
    scope.valid = false;
    clearTimeout(scope.windowTimer);
    if (scope.probeTimer) {
      clearTimeout(scope.probeTimer);
      scope.probeTimer = null;
    }
    scope.wakeProbe?.();
  }

  async #readSnapshot(): Promise<ClipboardSnapshot> {
    try {
      const port = this.#clipboard ?? (await defaultElectronClipboard());
      if (!port) return { digest: null, items: [] };
      const rawItems = await port.read();
      const seen = new Set<string>();
      const collected: EngineClipboardItem[] = [];
      let totalBytes = 0;
      for (const item of rawItems) {
        for (const type of supportedMimeTypes) {
          if (seen.has(type) || !item.types.includes(type)) continue;
          const blob = await item.getType(type);
          if (!isBlobLike(blob) || blob.size === 0) continue;
          if (totalBytes + blob.size > editingClipboardMaxBytes) {
            return { digest: null, items: [] };
          }
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (bytes.byteLength === 0) continue;
          totalBytes += bytes.byteLength;
          seen.add(type);
          collected.push({ type, bytes });
        }
      }
      if (!collected.length) return { digest: null, items: [] };
      return { digest: digestItems(collected), items: collected };
    } catch {
      return { digest: null, items: [] };
    }
  }
}
