import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { ReplyFolderResultSchema, type ReplyFolderResult } from "@opensteer/protocol";
import type { RunId } from "@opensteer/core";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import { z } from "zod";
import { isOutsideRoot } from "./agent-home.js";

const run = promisify(execFile);
type Reply = { readonly runId: RunId; readonly bindingGeneration: number };
type Reason = Extract<ReplyFolderResult, { reason: string }>["reason"];
class Skipped extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}
function failure(error: unknown): Reason {
  if (error instanceof Skipped) return error.reason;
  if ((error as NodeJS.ErrnoException)?.code === "ENOSPC") return "full";
  return "unavailable";
}
const manifest = z.object({
  id: z.uuid(),
  version: z.literal(1),
  measuredAt: z.number(),
  home: z.string(),
  bytes: z.number().nonnegative(),
  savedAt: z.number(),
  identity: z.string(),
});
const within = (parent: string, child: string) => !isOutsideRoot(relative(parent, child));
const remove = (path: string) => rm(path, { recursive: true, force: true });
const exists = async (path: string) =>
  lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

const measured = z.object({
  bytes: z.number().nonnegative(),
  contents: z.string(),
  identity: z.string(),
});
const report = z.union([measured, ReplyFolderResultSchema]);
const overhead = 8192; // private manifest, stage directory and receipts
const deadline = 30_000;

/** Capture promptly, outside the publication queue. Opening and expiry share
 * the queue so no save can disappear during an open. Working folders are
 * published to Agent home and are never candidates for expiry. */
export class ReplyFolders {
  readonly #queue = new MutationQueue();
  readonly #pending = new Map<string, Promise<boolean>>();
  readonly #directory: string;
  readonly #maxBytes: number;
  readonly #helper: string;
  #ready?: Promise<string> | undefined;
  readonly #skipped = new Map<string, Reason>();

  constructor(directory: string, options: { helper: string; maxBytes?: number }) {
    this.#directory = directory;
    this.#maxBytes = options.maxBytes ?? 2 * 1024 ** 3;
    this.#helper = options.helper;
  }

  async #tree(source: string, signal: AbortSignal, target?: string) {
    signal.throwIfAborted();
    const { stdout } = await run(
      this.#helper,
      ["reply-tree", source, ...(target ? [target] : [])],
      { signal, killSignal: "SIGKILL" },
    );
    const result = report.parse(JSON.parse(stdout));
    if ("reason" in result) throw new Skipped(result.reason);
    if (!("bytes" in result)) throw new Skipped("unavailable");
    return result;
  }

  async #init(home: string) {
    await ensurePrivateDirectory(this.#directory);
    const root = await realpath(this.#directory);
    await this.#checkLocation(home, root);
    for (const name of await readdir(root))
      if (name.startsWith("stage-")) await remove(join(root, name));
    return root;
  }

  async #root(home: string) {
    const root = await (this.#ready ??= this.#init(home).catch((error: unknown) => {
      this.#ready = undefined;
      throw error;
    }));
    await this.#checkLocation(home, root);
    return root;
  }

  async #checkLocation(home: string, root: string) {
    if (
      within(home, root) ||
      within(root, home) ||
      (await realpath(home)) !== home ||
      (await realpath(this.#directory)) !== root ||
      (await lstat(home)).dev !== (await lstat(root)).dev
    )
      throw new Skipped("disk");
  }

  #saved(root: string, reply: Reply) {
    return join(root, `save-${reply.runId}-${reply.bindingGeneration}`);
  }

  async #read(saved: string) {
    return manifest.parse(JSON.parse(await readFile(join(saved, "manifest.json"), "utf8")));
  }

  async #discard(root: string, saved: string) {
    const trash = join(root, "stage-" + randomUUID());
    await rename(saved, trash);
    await remove(trash);
  }

  async #expire(root: string, bytes: number, signal: AbortSignal) {
    const saves = [];
    for (const name of await readdir(root)) {
      if (!name.startsWith("save-")) continue;
      const saved = join(root, name);
      if (!(await exists(join(saved, "tree"))) || !(await exists(join(saved, "manifest.json")))) {
        await this.#discard(root, saved);
        continue;
      }
      const info = await this.#read(saved);
      saves.push({ saved, info });
    }
    // Editing the live tree can make old blocks private long after publication.
    // Refresh the last save and rotate through older ones without scanning the
    // entire history on every reply.
    saves.sort((a, b) => a.info.savedAt - b.info.savedAt);
    const oldestReading = saves.toSorted((a, b) => a.info.measuredAt - b.info.measuredAt)[0];
    for (const save of new Set([saves.at(-1), oldestReading])) {
      if (!save) continue;
      const { saved, info } = save;
      const current = await this.#tree(join(saved, "tree"), signal);
      info.bytes = current.bytes + overhead;
      info.measuredAt = Date.now();
      const next = join(saved, "next.json");
      await writeFile(next, JSON.stringify(info), { mode: 0o600 });
      await rename(next, join(saved, "manifest.json"));
    }
    for (const save of saves) bytes += save.info.bytes;
    for (const save of saves) {
      if (bytes <= this.#maxBytes) break;
      await this.#discard(root, save.saved);
      bytes -= save.info.bytes;
    }
  }

  save(home: string, source: string, reply: Reply): Promise<boolean> {
    const key = this.#saved("", reply);
    const pending = this.#pending.get(key);
    if (pending) return pending;
    const signal = AbortSignal.timeout(deadline);
    const saving = this.#capture(home, source, reply, signal)
      .catch((error: unknown) => {
        if (this.#skipped.size >= 256) this.#skipped.delete(this.#skipped.keys().next().value!);
        this.#skipped.set(key, signal.aborted ? "timeout" : failure(error));
        return false;
      })
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, saving);
    return saving;
  }

  async #capture(home: string, source: string, reply: Reply, signal: AbortSignal) {
    if (!within(home, source) || home === source) throw new Skipped("outside");
    const root = await this.#root(home);
    const original = await lstat(source, { bigint: true });
    if (!original.isDirectory() || (await realpath(source)) !== source)
      throw new Skipped("changed");
    if (original.dev !== (await lstat(root, { bigint: true })).dev) throw new Skipped("disk");
    const saved = this.#saved(root, reply);
    if (await exists(saved)) return false;
    const stage = join(root, "stage-" + randomUUID());
    await mkdir(stage, { mode: 0o700 });
    try {
      const savedAt = Date.now();
      const tree = await this.#tree(source, signal, join(stage, "tree"));
      const after = await lstat(source, { bigint: true });
      if (
        original.ino !== after.ino ||
        original.dev !== after.dev ||
        (await realpath(source)) !== source
      )
        throw new Skipped("changed");
      const bytes = tree.bytes + overhead;
      if (bytes > this.#maxBytes) throw new Skipped("budget");
      const info = {
        id: randomUUID(),
        version: 1,
        home,
        bytes,
        savedAt,
        measuredAt: Date.now(),
        identity: tree.identity,
      };
      await writeFile(join(stage, "manifest.json"), JSON.stringify(info), { mode: 0o600 });
      return await this.#queue.run(async () => {
        signal.throwIfAborted();
        await this.#expire(root, bytes, signal);
        signal.throwIfAborted();
        await rename(stage, saved);
        return true;
      });
    } finally {
      await remove(stage).catch(() => {});
    }
  }

  /** No destination means an availability check. Only a name assigned by the Home is accepted. */
  async open(
    home: string,
    reply: Reply,
    folder?: string,
    signal = AbortSignal.timeout(30000),
  ): Promise<ReplyFolderResult> {
    await this.#pending.get(this.#saved("", reply));
    return this.#queue
      .run<ReplyFolderResult>(async () => {
        signal.throwIfAborted();
        const root = await this.#root(home);
        const saved = this.#saved(root, reply);
        const tree = join(saved, "tree");
        if (!(await exists(tree)) || !(await exists(join(saved, "manifest.json"))))
          return { reason: this.#skipped.get(this.#saved("", reply)) ?? "missing" };
        const info = await this.#read(saved);
        if (info.home !== home || !(await lstat(tree)).isDirectory()) return { reason: "changed" };
        const result = { savedId: info.id };
        if (folder === undefined) return result;
        if (!/^try-[a-f0-9]{32}$/u.test(folder)) return { reason: "changed" };
        const destination = join(home, folder);
        const receipt = join(saved, folder);
        if (await exists(destination)) {
          // A lost response may be asked for again. Never reuse a different tree,
          // or overwrite an edit made since the first request.
          const expected = await readFile(receipt, "utf8");
          return (await this.#tree(destination, signal)).identity === expected
            ? result
            : { reason: "changed" };
        }
        const stage = join(root, "stage-" + randomUUID());
        const copy = join(stage, "tree");
        await mkdir(stage, { mode: 0o700 });
        try {
          const before = await this.#tree(tree, signal);
          if (before.identity !== info.identity) return { reason: "changed" };
          const opened = await this.#tree(tree, signal, copy);
          if (
            opened.contents !== before.contents ||
            (await this.#tree(tree, signal)).identity !== info.identity
          )
            return { reason: "changed" };
          await writeFile(receipt, opened.identity, { mode: 0o600 });
          if ((await realpath(home)) !== home || (await exists(destination)))
            return { reason: "changed" };
          signal.throwIfAborted();
          await rename(copy, destination);
          return result;
        } finally {
          await remove(stage).catch(() => {});
        }
      })
      .catch((error: unknown) => ({ reason: failure(error) }));
  }
}
