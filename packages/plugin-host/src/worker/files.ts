import { RpcTarget } from "cloudflare:workers";
import type { FileInfo, Result } from "@opensteer/plugin-framework/contract";
import type { Call } from "./capabilities.ts";

const chunkBytes = 1024 * 1024;
export const fileLimit = 64 * chunkBytes;
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (reason: string, message: string): Result<never> => ({
  ok: false,
  error: { reason, message },
});
const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
const valid = (path: string) =>
  typeof path === "string" &&
  path.startsWith("/") &&
  !path.includes("\0") &&
  (path === "/" ||
    path
      .slice(1)
      .split("/")
      .every((p) => p !== "" && p !== "." && p !== ".."));

interface Entry extends Record<string, SqlStorageValue> {
  type: "File" | "Directory";
  size: number;
}

/** The plugin's SQL facet cannot see file or host metadata. A write stages chunks
 * under its own name, so failure or cancellation leaves the old file intact. */
export class Files extends RpcTarget {
  readonly #storage: DurableObjectStorage;
  readonly #call: Call;
  constructor(storage: DurableObjectStorage, call: Call) {
    super();
    this.#storage = storage;
    this.#call = call;
    const sql = storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,type TEXT NOT NULL,size INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS chunks(path TEXT NOT NULL,seq INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(path,seq))",
    );
    sql.exec("INSERT OR IGNORE INTO files VALUES ('/','Directory',0)");
  }
  get #sql() {
    this.#call.live();
    return this.#storage.sql;
  }
  #entry(path: string) {
    if (!valid(path)) return;
    return this.#sql.exec<Entry>("SELECT type,size FROM files WHERE path=?", path).toArray()[0];
  }
  #free(path: string) {
    return (
      fileLimit -
      this.#sql
        .exec<{ n: number }>("SELECT coalesce(sum(size),0) AS n FROM files WHERE path<>?", path)
        .one().n
    );
  }
  stat(path: string): Result<FileInfo> {
    const entry = this.#entry(path);
    return entry ? ok({ ...entry, mtime: null }) : fail("NotFound", path);
  }
  list(path: string) {
    if (this.#entry(path)?.type !== "Directory") return fail("NotFound", path);
    const prefix = path === "/" ? "/" : path + "/";
    return ok(
      this.#sql
        .exec<{ path: string }>(
          "SELECT path FROM files WHERE instr(path,?)=1 ORDER BY path",
          prefix,
        )
        .toArray()
        .map((row) => row.path.slice(prefix.length))
        .filter((name) => name && !name.includes("/")),
    );
  }
  makeDirectory(path: string, options?: { recursive?: boolean }) {
    if (!valid(path) || (!options?.recursive && this.#entry(parent(path))?.type !== "Directory"))
      return fail("NotFound", path);
    let current = "";
    for (const part of path.split("/").filter(Boolean)) {
      current += "/" + part;
      if (this.#entry(current)?.type === "File") return fail("AlreadyExists", current);
      this.#sql.exec("INSERT OR IGNORE INTO files VALUES (?,'Directory',0)", current);
    }
    return ok(null);
  }
  read(path: string) {
    const entry = this.#entry(path);
    if (entry?.type !== "File") return fail("NotFound", path);
    const bytes = new Uint8Array(entry.size);
    for (const row of this.#sql.exec<{ data: ArrayBuffer; seq: number }>(
      "SELECT seq,data FROM chunks WHERE path=?",
      path,
    ))
      bytes.set(new Uint8Array(row.data), row.seq * chunkBytes);
    return ok(bytes);
  }
  stream(path: string, options?: { offset?: number; length?: number }) {
    const entry = this.#entry(path);
    if (entry?.type !== "File") return fail("NotFound", path);
    const start = options?.offset ?? 0;
    const end = Math.min(entry.size, start + (options?.length ?? entry.size));
    let seq = Math.floor(start / chunkBytes);
    return ok(
      new ReadableStream<Uint8Array>({
        pull: (controller) => {
          const base = seq * chunkBytes;
          if (base >= end) return controller.close();
          const row = this.#sql
            .exec<{ data: ArrayBuffer }>(
              "SELECT data FROM chunks WHERE path=? AND seq=?",
              path,
              seq++,
            )
            .one();
          controller.enqueue(new Uint8Array(row.data).slice(Math.max(0, start - base), end - base));
        },
      }),
    );
  }
  write(
    path: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    options?: { append?: boolean; exclusive?: boolean },
  ) {
    this.#call.live();
    return this.#call.track(this.#write(path, data, options));
  }
  async #write(
    path: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    options?: { append?: boolean; exclusive?: boolean },
  ) {
    if (!valid(path) || this.#entry(parent(path))?.type !== "Directory")
      return fail("NotFound", path);
    const existing = this.#entry(path);
    if (existing?.type === "Directory") return fail("BadResource", path);
    if (existing && options?.exclusive) return fail("AlreadyExists", path);
    const temp = crypto.randomUUID();
    const sql = this.#sql;
    const ceiling = this.#free(path);
    let size = options?.append ? (existing?.size ?? 0) : 0;
    let seq = Math.floor(size / chunkBytes);
    const first = seq;
    let used = size % chunkBytes;
    const pending = new Uint8Array(chunkBytes);
    if (used)
      pending.set(
        new Uint8Array(
          sql
            .exec<{ data: ArrayBuffer }>(
              "SELECT data FROM chunks WHERE path=? AND seq=?",
              path,
              seq,
            )
            .one().data,
        ),
      );
    const flush = () => {
      sql.exec("INSERT INTO chunks VALUES (?,?,?)", temp, seq++, pending.slice(0, used));
      used = 0;
    };
    const take = (bytes: Uint8Array) => {
      this.#call.live();
      if (!(bytes instanceof Uint8Array) || size + bytes.length > ceiling) return false;
      size += bytes.length;
      for (let at = 0; at < bytes.length;) {
        const n = Math.min(chunkBytes - used, bytes.length - at);
        pending.set(bytes.subarray(at, at + n), used);
        used += n;
        at += n;
        if (used === chunkBytes) flush();
      }
      return true;
    };
    const tooLarge = () => fail("TooLarge", "Plugin files may use at most 64 MiB.");
    try {
      if (data instanceof Uint8Array) {
        if (!take(data)) return tooLarge();
      } else {
        const reader = data.getReader();
        const { signal } = this.#call;
        const stop = () => void reader.cancel(signal.reason).catch(() => undefined);
        signal.addEventListener("abort", stop, { once: true });
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!take(value)) {
              await reader.cancel();
              return tooLarge();
            }
          }
        } finally {
          signal.removeEventListener("abort", stop);
        }
      }
      this.#call.live();
      if (used) flush();
      return this.#storage.transactionSync(() => {
        const now = this.#entry(path);
        if (now?.type === "Directory" || this.#entry(parent(path))?.type !== "Directory")
          return fail("BadResource", path);
        if (now && options?.exclusive) return fail("AlreadyExists", path);
        if (options?.append && now?.size !== existing?.size)
          return fail("BadResource", "File changed during append");
        if (size > this.#free(path)) return tooLarge();
        sql.exec("DELETE FROM chunks WHERE path=? AND seq>=?", path, first);
        sql.exec("UPDATE chunks SET path=? WHERE path=?", path, temp);
        sql.exec("INSERT OR REPLACE INTO files VALUES (?,'File',?)", path, size);
        return ok(null);
      });
    } finally {
      sql.exec("DELETE FROM chunks WHERE path=?", temp);
    }
  }
  #transfer(from: string, to: string, move: boolean, overwrite: boolean) {
    const entry = this.#entry(from);
    if (entry?.type !== "File" || !valid(to) || this.#entry(parent(to))?.type !== "Directory")
      return fail("NotFound", from);
    const target = this.#entry(to);
    if (target && (!overwrite || target.type === "Directory")) return fail("AlreadyExists", to);
    if (from === to) return ok(null);
    if (!move && entry.size > this.#free(to)) return fail("TooLarge", to);
    return this.#storage.transactionSync(() => {
      this.#sql.exec("DELETE FROM chunks WHERE path=?", to);
      if (move) {
        this.#sql.exec("UPDATE chunks SET path=? WHERE path=?", to, from);
        this.#sql.exec("DELETE FROM files WHERE path=?", from);
      } else
        this.#sql.exec("INSERT INTO chunks SELECT ?,seq,data FROM chunks WHERE path=?", to, from);
      this.#sql.exec("INSERT OR REPLACE INTO files VALUES (?,'File',?)", to, entry.size);
      return ok(null);
    });
  }
  copy(from: string, to: string, options?: { overwrite?: boolean }) {
    return this.#transfer(from, to, false, options?.overwrite ?? true);
  }
  rename(from: string, to: string) {
    return this.#transfer(from, to, true, true);
  }
  remove(path: string, options?: { recursive?: boolean }) {
    if (!this.#entry(path) || path === "/") return fail("NotFound", path);
    const prefix = path + "/";
    if (
      !options?.recursive &&
      this.#sql.exec("SELECT 1 FROM files WHERE instr(path,?)=1 LIMIT 1", prefix).toArray().length
    )
      return fail("BadResource", path + " is not empty");
    for (const table of ["chunks", "files"])
      this.#sql.exec(`DELETE FROM ${table} WHERE path=? OR instr(path,?)=1`, path, prefix);
    return ok(null);
  }
}
