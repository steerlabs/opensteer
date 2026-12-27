import { execFile } from "node:child_process";
import { once } from "node:events";
import { relative, sep } from "node:path";
import { promisify } from "node:util";
import type { RunId } from "@opensteer/core";
import { ReplyFolderResultSchema, type ReplyFolderResult } from "@opensteer/protocol";

const run = promisify(execFile);
type Reply = { readonly runId: RunId; readonly bindingGeneration: number };
const key = (reply: Reply) => `save-${reply.runId}-${reply.bindingGeneration}`;
const deadline = 30_000;

/** The helper locks the store across publication, opening and expiry. Register
 * immediately and spawn it off the terminal event's critical path. */
export class ReplyFolders {
  readonly #pending = new Map<
    string,
    { source: string; saving: Promise<boolean>; stop: AbortController }
  >();
  #canSave?: boolean;
  readonly #directory: string;
  readonly #helper: string;
  readonly #maxBytes: number;

  constructor(directory: string, options: { helper: string; maxBytes?: number }) {
    // macOS spells temporary roots /var or /tmp. Pin their system
    // locations explicitly, never resolve a user-controlled parent.
    this.#directory =
      process.platform === "darwin" && /^\/(?:var|tmp)\//u.test(directory)
        ? "/private" + directory
        : directory;
    this.#helper = options.helper;
    this.#maxBytes = options.maxBytes ?? 32 * 1024 ** 3;
  }

  async #call(
    home: string,
    operation: object,
    signal = AbortSignal.timeout(deadline),
  ): Promise<ReplyFolderResult> {
    signal.throwIfAborted();
    const { stdout } = await run(
      this.#helper,
      ["reply-tree", this.#directory, home, JSON.stringify({ ...operation, max: this.#maxBytes })],
      { signal, killSignal: "SIGKILL" },
    );
    return ReplyFolderResultSchema.parse(JSON.parse(stdout));
  }

  async sweep(main: boolean) {
    // Only the first sweep needs to hold off new saves until backup exclusion succeeds.
    if (!main || this.#canSave === undefined) this.#canSave = false;
    if (!("copied" in (await this.#call("", { op: main ? "sweep" : "purge" })))) return;
    if (main && process.platform === "darwin") {
      await run("/usr/bin/xattr", [
        "-p",
        "com.apple.metadata:com_apple_backup_excludeItem",
        this.#directory,
      ]).catch(() => run("/usr/bin/tmutil", ["addexclusion", this.#directory], { timeout: 30000 }));
    }
    this.#canSave = main;
  }

  save(home: string, source: string, reply: Reply): Promise<boolean> {
    if (this.#canSave === false) return Promise.resolve(false);
    const id = key(reply);
    const pending = this.#pending.get(id);
    if (pending) return pending.saving;
    const stop = new AbortController();
    const saving = Promise.resolve()
      .then(() =>
        this.#call(
          home,
          { op: "save", key: id, folder: relative(home, source) },
          AbortSignal.any([stop.signal, AbortSignal.timeout(deadline)]),
        ),
      )
      .then(
        (result) => "copied" in result,
        () => false,
      )
      .finally(() => this.#pending.delete(id));
    this.#pending.set(id, { source, saving, stop });
    return saving;
  }

  // A follow-up may wait briefly. Kill a stalled helper before giving the
  // next Run the folder so its writes cannot be published for this reply.
  async beforeRun(source: string) {
    const pending = [...this.#pending.values()].filter(
      (p) => (p.source + sep).startsWith(source + sep) || (source + sep).startsWith(p.source + sep),
    );
    if (!pending.length) return;
    const timer = setTimeout(() => pending.forEach((p) => p.stop.abort()), 2000);
    try {
      await Promise.all(pending.map((p) => p.saving));
    } finally {
      clearTimeout(timer);
    }
  }

  async open(
    home: string,
    reply: Reply,
    folder: string,
    signal = AbortSignal.timeout(deadline),
  ): Promise<ReplyFolderResult> {
    const pending = this.#pending.get(key(reply));
    if (pending) {
      const done = new AbortController();
      try {
        signal.throwIfAborted();
        await Promise.race([pending.saving, once(signal, "abort", { signal: done.signal })]);
      } finally {
        done.abort();
      }
    }
    signal.throwIfAborted();
    return this.#call(home, { op: "open", key: key(reply), folder }, signal);
  }
}
