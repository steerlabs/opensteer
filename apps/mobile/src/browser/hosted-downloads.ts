import type { HostClient, HostedBrowser, HostedFrameHost } from "@opensteer/client/host";
import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { shareAsync } from "expo-sharing";

type Piece = Parameters<NonNullable<HostedFrameHost["downloadChunk"]>>[0];
interface Transfer {
  dir: Directory;
  file: File;
  name: string;
  size: number;
  next: number;
  bytes: number;
  tab: string;
  ready: boolean;
  sharing?: boolean;
  shareFailed?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const interrupted = "The download was interrupted.";
const resuming = "Resuming download… Keeping this page open helps it finish faster.";
const room = "Finish another download first.";
const limit = 512 * 1024 * 1024;
const cacheFolder = "hosted-downloads";
const sharing = new Set<string>();
let held: {
  client: HostClient;
  store: HostedDownloads;
  browser?: HostedBrowser;
  stop?: () => void;
} | null = null;

function dropHeld() {
  const current = held;
  held = null;
  current?.stop?.();
  current?.store.clear();
}

/** Drop leftovers from a killed process. A live system sheet releases its own copy on return. */
export function clearHostedDownloadCache() {
  dropHeld();
  try {
    const root = new Directory(Paths.cache, cacheFolder);
    if (!root.exists) return;
    if (sharing.size === 0) return remove(root);
    for (const child of root.list()) if (!sharing.has(child.name)) remove(child);
  } catch {
    // Cache storage can be unavailable at launch. Retry at the next sign-out.
  }
}

function remove(dir: Directory | File) {
  try {
    dir.delete();
  } catch {
    // The OS may already have evicted this cache entry.
  }
}

function filename(name: string) {
  const base = name.split(/[\\/]/u).pop() ?? "";
  const clean = base.replace(/[\p{Cc}\p{Cf}%?#:]/gu, "_").trim();
  return (
    Array.from(clean)
      .slice(-60)
      .join("")
      .replace(/^[.\s]+/u, "") || "download"
  );
}

/** Downloads held for one signed-in client. Keep only a file reference and byte counts between writes. */
export class HostedDownloads {
  private files = new Map<string, Transfer>();
  private listeners = new Set<() => void>();
  private oversized: string | undefined;
  private errorTab: string | undefined;
  error: string | null = null;
  stopped: string | null = null;
  constructor(changed?: () => void) {
    if (changed) this.listeners.add(changed);
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  errorFor(tab: string | null) {
    return this.errorTab === undefined || this.errorTab === tab ? this.error : null;
  }
  private changed() {
    for (const listener of this.listeners) listener();
  }
  get ready() {
    for (const [id, file] of this.files)
      if (file.ready && !file.sharing)
        return {
          id,
          name: file.shareFailed ? "Couldn’t share " + filename(file.name) : filename(file.name),
        };
    return null;
  }
  private discard(id: string) {
    const file = this.files.get(id);
    if (!file) return;
    clearTimeout(file.timer);
    this.files.delete(id);
    if (!file.sharing) remove(file.dir);
    if (this.error === room && this.files.size < 3) this.error = this.stopped = null;
  }
  dismiss(id?: string) {
    if (id) this.discard(id);
    else this.error = null;
    this.changed();
  }
  async share(id: string) {
    const file = this.files.get(id);
    if (!file?.ready || file.sharing) return;
    // A share sheet may background or unmount this page while it reads the file.
    file.sharing = true;
    sharing.add(file.dir.name);
    this.changed();
    try {
      await shareAsync(file.file.uri);
    } catch {
      if (this.files.get(id) === file) {
        file.sharing = false;
        file.shareFailed = true;
        this.changed();
        return;
      }
    } finally {
      sharing.delete(file.dir.name);
    }
    if (this.files.get(id) === file) this.discard(id);
    remove(file.dir);
    this.changed();
  }
  clear(tab?: string | null) {
    if (tab === null) return;
    let dropped = false;
    for (const [id, file] of Array.from(this.files))
      if (tab === undefined || (!file.ready && file.tab === tab)) {
        this.discard(id);
        dropped = true;
      }
    if (tab === undefined || this.errorTab === tab) {
      dropped ||= this.error !== null || this.stopped !== null || this.oversized !== undefined;
      this.error = this.stopped = null;
      this.oversized = this.errorTab = undefined;
    }
    if (dropped) this.changed();
  }
  interrupt(pending?: string, tab?: string | null) {
    if (tab === null) return;
    if (pending && pending !== this.stopped && !this.files.has(pending))
      this.fail(pending, resuming, tab);
    for (const [id, file] of Array.from(this.files))
      if (!file.ready && (tab === undefined || file.tab === tab)) this.fail(id, resuming, file.tab);
  }
  completed(id: string, size: number, tab?: string) {
    if (size <= limit || this.oversized === id) return;
    this.oversized = id;
    this.fail(id, "This file is too large for this phone. It stays in the cloud browser.", tab);
  }
  failed(id: string, missing = false, tab?: string) {
    const file = this.files.get(id);
    if (missing && !file?.ready) {
      this.fail(id, "This file is no longer available in the cloud browser.", tab);
      return;
    }
    if ((file && !file.ready) || (this.stopped === id && this.error === resuming))
      this.fail(id, "The cloud browser couldn’t deliver this file.", tab);
  }
  private fail(id: string, message: string, tab = this.files.get(id)?.tab) {
    this.discard(id);
    this.stopped = id;
    this.error = message;
    this.errorTab = tab;
    this.changed();
    return false;
  }
  write(piece: Piece, tab = piece.tabId): boolean {
    const { id, i, name, data, size, last } = piece;
    let entry = this.files.get(id);
    if (entry?.ready) return entry.name === name && entry.size === size;
    if (!entry && i !== 0) return false;
    // A show or a replacement socket can restart before the local timer fires.
    if (entry && i === 0) {
      this.discard(id);
      entry = undefined;
    }
    if (size > limit) {
      this.completed(id, size, tab);
      return false;
    }
    if (!entry) {
      if (this.files.size >= 3) return this.fail(id, room, tab);
      let dir: Directory | undefined;
      try {
        dir = new Directory(Paths.cache, cacheFolder, randomUUID());
        dir.create({ intermediates: true });
        const file = new File(dir, filename(name));
        file.create();
        entry = { dir, file, name, size, bytes: 0, next: 0, tab, ready: false };
        this.files.set(id, entry);
        if (this.stopped === id) {
          this.stopped = null;
          this.error = null;
          this.changed();
        }
      } catch {
        if (dir) remove(dir);
        return this.fail(id, "Couldn’t create this file. Check your phone’s storage.", tab);
      }
    }
    if (
      entry.next !== i ||
      entry.name !== name ||
      entry.size !== size ||
      data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/u.test(data)
    )
      return this.fail(id, interrupted);
    const bytes = (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    entry.bytes += bytes;
    if (entry.bytes > size || last !== (entry.bytes === size) || (!last && !bytes))
      return this.fail(id, interrupted);
    try {
      entry.file.writeSync(data, { encoding: "base64", append: true });
      if ((piece.receipt || last) && entry.file.size !== entry.bytes)
        return this.fail(id, interrupted);
    } catch {
      return this.fail(id, "Couldn’t save this file. Check your phone’s storage.");
    }
    entry.next++;
    clearTimeout(entry.timer);
    if (last) {
      entry.ready = true;
      this.changed();
    } else entry.timer = setTimeout(() => this.fail(id, resuming), 30000);
    return true;
  }
}

export function hostedDownloadsFor(browser: HostedBrowser): HostedDownloads {
  if (held?.client !== browser.client) {
    dropHeld();
    held = { client: browser.client, store: new HostedDownloads() };
  }
  if (held.browser !== browser && browser.getSnapshot().phase !== "signedOut") {
    held.stop?.();
    held.browser = browser;
    held.stop = browser.subscribe(() => {
      if (browser.getSnapshot().phase === "signedOut") dropHeld();
    });
  }
  return held.store;
}
