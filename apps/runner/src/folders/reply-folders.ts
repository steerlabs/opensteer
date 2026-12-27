import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { relative } from "node:path";
import { promisify } from "node:util";
import type { RunId } from "@opensteer/core";
import {
  ReplyFolderResultSchema,
  ReplyInventorySchema,
  type ReplyFolderResult,
} from "@opensteer/protocol";

const run = promisify(execFile);
type Reply = { readonly runId: RunId; readonly bindingGeneration: number };
const key = (reply: Reply) => `save-${reply.runId}-${reply.bindingGeneration}`;
const deadline = 30_000;

/** The helper locks the store across publication, opening and expiry. Register
 * immediately and spawn it off the terminal event's critical path. */
export class ReplyFolders {
  readonly #pending = new Map<string, Promise<boolean>>();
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

  async #call(home: string, operation: object, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    const { stdout } = await run(
      this.#helper,
      ["reply-tree", this.#directory, home, JSON.stringify({ ...operation, max: this.#maxBytes })],
      { signal, killSignal: "SIGKILL" },
    );
    return JSON.parse(stdout);
  }

  save(home: string, source: string, reply: Reply): Promise<boolean> {
    const id = key(reply);
    const pending = this.#pending.get(id);
    if (pending) return pending;
    const saving = Promise.resolve()
      .then(async () => {
        const result = ReplyFolderResultSchema.parse(
          await this.#call(
            home,
            { op: "save", key: id, id: randomUUID(), folder: relative(home, source) },
            AbortSignal.timeout(deadline),
          ),
        );
        return "savedId" in result;
      })
      .catch(() => false)
      .finally(() => this.#pending.delete(id));
    this.#pending.set(id, saving);
    return saving;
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
        await Promise.race([pending, once(signal, "abort", { signal: done.signal })]);
      } finally {
        done.abort();
      }
    }
    signal.throwIfAborted();
    return ReplyFolderResultSchema.parse(
      await this.#call(home, { op: "open", key: key(reply), folder }, signal),
    );
  }

  async clean(home: string, remove: readonly string[], signal = AbortSignal.timeout(deadline)) {
    return ReplyInventorySchema.parse(await this.#call(home, { op: "clean", remove }, signal));
  }
}
