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

export interface ElectronClipboardWritesOptions {
  readonly webContentsId: (page: BrowserPage) => number | null;
  readonly clipboard?: ElectronClipboardPort;
  readonly windowMs?: number;
  readonly probeDelaysMs?: readonly number[];
  readonly sameDigestSettleMs?: number;
}

interface ClipboardSnapshot {
  readonly digest: string | null;
  readonly items: readonly EngineClipboardItem[];
}

interface ActiveScope {
  readonly webContentsId: number;
  readonly beforeDigest: string | null;
  readonly publish: (items: readonly EngineClipboardItem[]) => Promise<void>;
  readonly windowTimer: ReturnType<typeof setTimeout>;
  valid: boolean;
  probing: boolean;
  probeAgain: boolean;
  probeTimer: ReturnType<typeof setTimeout> | null;
  wakeProbe: (() => void) | null;
}

const supportedMimeTypes = ["text/plain", "text/html"] as const;
const defaultWindowMs = 1_500;
const defaultProbeDelaysMs = [10, 25, 60, 120] as const;
const defaultSameDigestSettleMs = 70;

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

async function defaultElectronClipboard(): Promise<ElectronClipboardPort | null> {
  const electron = await import("electron");
  return typeof electron.clipboard?.read === "function" ? electron.clipboard : null;
}

/**
 * Observes page-initiated clipboard writes (Copy buttons and `execCommand('copy')`)
 * on Electron without ever clearing or overwriting the machine clipboard.
 *
 * Pre-existing machine clipboard data is never published: a write is emitted only
 * when the target WebContents itself triggered a clipboard write during an active
 * remote viewer activation AND either the clipboard content changed from its
 * pre-activation digest or it matches a value previously confirmed as a page write.
 */
export class ElectronClipboardWrites implements PageClipboardWriter {
  readonly #webContentsId: (page: BrowserPage) => number | null;
  readonly #clipboard: ElectronClipboardPort | undefined;
  readonly #windowMs: number;
  readonly #probeDelaysMs: readonly number[];
  readonly #sameDigestSettleMs: number;
  #active: ActiveScope | null = null;
  #lastPublishedDigest: string | null = null;
  #closed = false;

  constructor(options: ElectronClipboardWritesOptions) {
    this.#webContentsId = options.webContentsId;
    this.#clipboard = options.clipboard;
    this.#windowMs = options.windowMs ?? defaultWindowMs;
    this.#probeDelaysMs = options.probeDelaysMs ?? defaultProbeDelaysMs;
    this.#sameDigestSettleMs = options.sameDigestSettleMs ?? defaultSameDigestSettleMs;
  }

  async begin(
    page: BrowserPage,
    publish: (items: readonly EngineClipboardItem[]) => Promise<void>,
  ): Promise<PageClipboardWriteScope> {
    this.#endActive();
    const id = this.#closed ? null : this.#webContentsId(page);
    if (id === null) {
      return { invalidate: () => undefined, finish: async () => undefined };
    }
    const before = await this.#readSnapshot();
    if (this.#closed || page.isClosed()) {
      return { invalidate: () => undefined, finish: async () => undefined };
    }
    const scope: ActiveScope = {
      webContentsId: id,
      beforeDigest: before.digest,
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

  /** Fast-path notification from session permission checks or isolated-world copy events. */
  notifyWriteAttempt(webContentsId: number): void {
    const scope = this.#active;
    if (!scope || !scope.valid || scope.webContentsId !== webContentsId) return;
    if (scope.probing) {
      scope.probeAgain = true;
      return;
    }
    scope.probing = true;
    void this.#runProbes(scope).catch(() => undefined);
  }

  close(): void {
    this.#closed = true;
    this.#endActive();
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
          if (!scope.valid || this.#active !== scope) return;
          const current = await this.#readSnapshot();
          if (!scope.valid || this.#active !== scope) return;
          if (current.digest === null || !current.items.length) continue;
          const changed = current.digest !== scope.beforeDigest;
          const repeatedOwnWrite =
            !changed &&
            scope.beforeDigest !== null &&
            scope.beforeDigest === this.#lastPublishedDigest &&
            elapsed >= this.#sameDigestSettleMs;
          if (changed || repeatedOwnWrite) {
            this.#lastPublishedDigest = current.digest;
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
      const hash = createHash("sha256");
      for (const entry of collected) {
        hash.update(entry.type);
        hash.update("\0");
        hash.update(String(entry.bytes.byteLength));
        hash.update("\0");
        hash.update(entry.bytes);
      }
      return { digest: hash.digest("hex"), items: collected };
    } catch {
      return { digest: null, items: [] };
    }
  }
}
