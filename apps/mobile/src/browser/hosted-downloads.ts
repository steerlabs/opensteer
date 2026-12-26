import type { HostedFrameHost } from "@opensteer/client/host";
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
  ready: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const interrupted = "Download interrupted. Keep this page open and try again.";
const limit = 512 * 1024 * 1024;

function remove(dir: Directory) {
  try {
    dir.delete();
  } catch {
    // The OS may already have evicted this cache entry.
  }
}

function filename(name: string) {
  const base = name.split(/[\\/]/u).pop() ?? "";
  const clean = base
    .replace(/[\p{Cc}\p{Cf}%?#:]/gu, "_")
    .trim()
    .replace(/^\.+/u, "");
  return Array.from(clean).slice(-60).join("") || "download";
}

/** One visible page. Keep only a file reference and byte counts between writes. */
export class HostedDownloads {
  private files = new Map<string, Transfer>();
  private changed: () => void;
  error: string | null = null;
  stopped: string | null = null;
  constructor(changed: () => void) {
    this.changed = changed;
  }
  get ready() {
    for (const [id, file] of this.files) if (file.ready) return { id, name: filename(file.name) };
    return null;
  }
  private discard(id: string) {
    const file = this.files.get(id);
    if (!file) return;
    clearTimeout(file.timer);
    this.files.delete(id);
    remove(file.dir);
  }
  dismiss(id?: string) {
    if (id) this.discard(id);
    else this.error = null;
    this.changed();
  }
  async share(id: string) {
    const file = this.files.get(id);
    if (!file?.ready) return;
    // A share sheet may background or unmount this page while it reads the file.
    this.files.delete(id);
    this.changed();
    try {
      await shareAsync(file.file.uri);
    } catch {
      this.fail(id, "Couldn’t share this file. Try downloading it again.");
    } finally {
      remove(file.dir);
    }
  }
  clear() {
    for (const id of this.files.keys()) this.discard(id);
    this.error = null;
    this.stopped = null;
    this.changed();
  }
  interrupt(pending?: string) {
    if (pending && pending !== this.stopped && !this.files.has(pending))
      this.fail(pending, interrupted);
    for (const [id, file] of this.files) if (!file.ready) this.fail(id, interrupted);
  }
  failed(id: string) {
    const file = this.files.get(id);
    if (file && !file.ready) this.fail(id, interrupted);
  }
  private fail(id: string, message: string) {
    this.discard(id);
    this.stopped = id;
    this.error = message;
    this.changed();
    return false;
  }
  write(piece: Piece): boolean {
    const { id, i, name, data, size, last } = piece;
    let entry = this.files.get(id);
    if (entry?.ready || (!entry && i !== 0)) return false;
    if (size > limit) return this.fail(id, "This file is larger than the 512 MB limit.");
    if (!entry) {
      if (this.files.size >= 3) return this.fail(id, "Finish another download first.");
      let dir: Directory | undefined;
      try {
        dir = new Directory(Paths.cache, randomUUID());
        dir.create();
        const file = new File(dir, filename(name));
        file.create();
        entry = { dir, file, name, size, bytes: 0, next: 0, ready: false };
        this.files.set(id, entry);
        if (this.stopped === id) {
          this.stopped = null;
          this.error = null;
          this.changed();
        }
      } catch {
        if (dir) remove(dir);
        return this.fail(id, "Couldn’t create this file. Check your phone’s storage.");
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
    } else entry.timer = setTimeout(() => this.fail(id, interrupted), 30000);
    return true;
  }
}
