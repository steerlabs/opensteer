import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { AttachmentPageSchema, ThreadIdSchema, type ReadyAttachment } from "@opensteer/core";
import { hostRoute, runnerFileRoutePaths, type RunAttachmentPlan } from "@opensteer/protocol";
import { HostTransportError, type HostTransport } from "@opensteer/runner-client";
import {
  ensurePrivateDirectory,
  noFollowFlag,
  setPrivateHandleMode,
} from "@opensteer/shared/privateFiles";
import type { RunnerLogger } from "../host/host-connection.js";

export type ReadyRunnerAttachment = ReadyAttachment;
export interface ResolvedRunnerAttachment {
  readonly attachment: ReadyRunnerAttachment;
  readonly path: string;
}

interface AttachmentPreparation {
  readonly threadId: string;
  readonly signal: AbortSignal;
  readonly token: () => string;
  readonly inventory: RunAttachmentPlan | null;
  readonly required: ReadonlySet<string>;
}

interface Reconcile {
  readonly abort: AbortController;
  readonly done: Promise<void>;
}

interface VerifiedFile {
  readonly sha256: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

function verifiedFile(sha256: string, stat: Stats): VerifiedFile {
  return {
    sha256,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

function matchesVerifiedFile(file: VerifiedFile, sha256: string, stat: Stats): boolean {
  return (
    file.sha256 === sha256 &&
    file.dev === stat.dev &&
    file.ino === stat.ino &&
    file.size === stat.size &&
    file.mtimeMs === stat.mtimeMs &&
    file.ctimeMs === stat.ctimeMs
  );
}

/**
 * Model-visible files live at `<Thread>/<attachment ID>/<name>`. IDs are immutable
 * and the leaf preserves the user's name for consumers that infer a file's type.
 */
export class AttachmentCache {
  readonly #root: string;
  readonly #hostTransport: HostTransport;
  readonly #logger: RunnerLogger | undefined;
  readonly #preparations = new Map<string, Promise<void>>();
  readonly #reconciles = new Map<string, Reconcile>();
  readonly #verifiedFiles = new Map<string, VerifiedFile>();

  constructor(options: {
    readonly root: string;
    readonly hostTransport: HostTransport;
    readonly logger?: RunnerLogger;
  }) {
    this.#root = resolve(options.root);
    this.#hostTransport = options.hostTransport;
    this.#logger = options.logger;
  }

  get root(): string {
    return this.#root;
  }

  /** The Host is authoritative; a new Runner reconstructs this disposable cache. */
  async reset(): Promise<void> {
    await Promise.all(this.#preparations.values());
    await Promise.all([...this.#reconciles.keys()].map((id) => this.#cancelReconcile(id)));
    this.#verifiedFiles.clear();
    await rm(this.#root, { force: true, recursive: true });
    await ensurePrivateDirectory(this.#root);
  }

  async clear(threadId: string): Promise<void> {
    ThreadIdSchema.parse(threadId);
    await this.#serialize(threadId, async () => {
      const directory = await this.directory(threadId);
      this.#forgetFiles(directory);
      for (const entry of await readdir(directory))
        await rm(join(directory, entry), { force: true, recursive: true });
    });
  }

  async directory(threadId: string): Promise<string> {
    ThreadIdSchema.parse(threadId);
    await ensurePrivateDirectory(this.#root, "Attachment cache root is not a directory");
    const directory = join(this.#root, threadId);
    await ensurePrivateDirectory(directory, "Attachment cache Thread path is not a directory");
    return directory;
  }

  prepare(input: AttachmentPreparation): Promise<ReadonlyMap<string, ResolvedRunnerAttachment>> {
    if (!ThreadIdSchema.safeParse(input.threadId).success)
      return Promise.reject(new Error("Invalid attachment cache Thread ID"));
    return this.#serialize(input.threadId, async () => {
      input.signal.throwIfAborted();
      const directory = await this.directory(input.threadId);
      let inventory = new Map<string, ReadyRunnerAttachment>();
      let complete = input.inventory?.complete ?? false;
      for (const attachment of input.inventory?.inventory ?? [])
        this.#addAttachment(inventory, input.threadId, attachment);
      // A partial envelope may omit referenced files. A steer has no envelope.
      if (!input.inventory || (!complete && [...input.required].some((id) => !inventory.has(id)))) {
        inventory = await this.#list(input);
        complete = true;
      }
      if (complete) await this.#prune(directory, inventory, input.signal);
      const required = await this.#download(
        directory,
        [...inventory.values()].filter((file) => input.required.has(file.id)),
        input,
      );
      const remaining = [...inventory.values()].filter((file) => !input.required.has(file.id));
      if (!complete || remaining.length > 0) this.#reconcile(directory, input, remaining, complete);
      return required;
    });
  }

  async #serialize<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    // Cancel now as well as after the prior foreground preparation settles,
    // since that preparation may still be about to launch a reconcile.
    this.#reconciles.get(threadId)?.abort.abort();
    const prior = this.#preparations.get(threadId) ?? Promise.resolve();
    const result = prior.then(async () => {
      await this.#cancelReconcile(threadId);
      return work();
    });
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    this.#preparations.set(threadId, done);
    try {
      return await result;
    } finally {
      if (this.#preparations.get(threadId) === done) this.#preparations.delete(threadId);
    }
  }

  async #cancelReconcile(threadId: string): Promise<void> {
    const previous = this.#reconciles.get(threadId);
    previous?.abort.abort();
    await previous?.done;
  }

  #reconcile(
    directory: string,
    input: AttachmentPreparation,
    remaining: readonly ReadyRunnerAttachment[],
    complete: boolean,
  ): void {
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, input.signal]);
    const scoped = { ...input, signal };
    const done = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted();
        if (complete) {
          await this.#download(directory, remaining, scoped);
          return;
        }
        const inventory = await this.#list(scoped);
        await this.#prune(directory, inventory, signal);
        await this.#download(
          directory,
          [...inventory.values()].filter((file) => !input.required.has(file.id)),
          scoped,
        );
      })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          this.#logger?.error("Attachment cache reconcile failed", {
            threadId: input.threadId,
            ...(error instanceof HostTransportError
              ? { kind: error.kind, status: error.status, code: error.code, route: error.route }
              : {}),
          });
        }
      })
      .finally(() => {
        if (this.#reconciles.get(input.threadId)?.abort === abort)
          this.#reconciles.delete(input.threadId);
      });
    this.#reconciles.set(input.threadId, { abort, done });
  }

  async #list(input: AttachmentPreparation): Promise<Map<string, ReadyRunnerAttachment>> {
    const inventory = new Map<string, ReadyRunnerAttachment>();
    const cursors = new Set<string>();
    const route = hostRoute(runnerFileRoutePaths.attachments);
    let cursor: string | null = null;
    do {
      const path = cursor ? `${route}?after=${encodeURIComponent(cursor)}` : route;
      const response = await this.#request(path, input);
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of response) {
        length += chunk.byteLength;
        if (length > 256 * 1024) throw new Error("Attachment inventory page is too large");
        chunks.push(Buffer.from(chunk));
      }
      const parsed = AttachmentPageSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      for (const attachment of parsed.attachments)
        this.#addAttachment(inventory, input.threadId, attachment);
      cursor = parsed.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("Attachment inventory cursor repeated");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return inventory;
  }

  #addAttachment(
    inventory: Map<string, ReadyRunnerAttachment>,
    threadId: string,
    attachment: ReadyRunnerAttachment,
  ): void {
    if (inventory.has(attachment.id)) throw new Error("Attachment inventory repeated an ID");
    if (attachment.threadId !== threadId || !attachment.messageId)
      throw new Error("Attachment inventory returned an unbound or foreign Thread file");
    inventory.set(attachment.id, attachment);
  }

  async #prune(
    directory: string,
    inventory: ReadonlyMap<string, ReadyRunnerAttachment>,
    signal: AbortSignal,
  ): Promise<void> {
    this.#forgetFiles(directory, inventory);
    for (const entry of await readdir(directory)) {
      signal.throwIfAborted();
      if (entry !== "exports" && !inventory.has(entry))
        await rm(join(directory, entry), { force: true, recursive: true });
    }
  }

  #forgetFiles(directory: string, inventory?: ReadonlyMap<string, ReadyRunnerAttachment>): void {
    for (const path of this.#verifiedFiles.keys()) {
      const folder = dirname(path);
      if (dirname(folder) === directory && !inventory?.has(basename(folder)))
        this.#verifiedFiles.delete(path);
    }
  }

  async #download(
    directory: string,
    files: readonly ReadyRunnerAttachment[],
    input: AttachmentPreparation,
  ): Promise<Map<string, ResolvedRunnerAttachment>> {
    const result = new Map<string, ResolvedRunnerAttachment>();
    const pending = files.values();
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, input.signal]);
    const scoped = { ...input, signal };
    const worker = async () => {
      try {
        for (const attachment of pending) {
          signal.throwIfAborted();
          const folder = join(directory, attachment.id);
          await ensurePrivateDirectory(folder, "Attachment cache entry is not a directory");
          const path = join(folder, attachmentFileName(attachment.name));
          await this.#ensureVerified(path, attachment, scoped);
          result.set(attachment.id, { attachment, path });
        }
      } catch (error) {
        abort.abort(error);
        throw error;
      }
    };
    await Promise.allSettled(Array.from({ length: Math.min(4, files.length) }, worker));
    signal.throwIfAborted();
    return result;
  }

  async #ensureVerified(
    path: string,
    attachment: ReadyRunnerAttachment,
    input: AttachmentPreparation,
  ): Promise<void> {
    if (await this.#verifyCachedFile(path, attachment, input.signal)) return;
    this.#verifiedFiles.delete(path);
    await rm(path, { force: true });

    const temporary = `${path}.${randomUUID()}.partial`;
    const route = hostRoute(runnerFileRoutePaths.attachmentContent, {
      attachmentId: attachment.id,
    });
    const output = await open(temporary, "wx", 0o600);
    let installed = false;
    try {
      const response = await this.#request(route, input);
      const hash = createHash("sha256");
      let length = 0;
      for await (const chunk of response) {
        input.signal.throwIfAborted();
        length += chunk.byteLength;
        if (length > attachment.sizeBytes)
          throw new Error("Attachment download exceeded declared size");
        hash.update(chunk);
        let offset = 0;
        while (offset < chunk.byteLength) {
          const written = await output.write(chunk, offset, chunk.byteLength - offset);
          if (written.bytesWritten === 0) throw new Error("Attachment cache write stalled");
          offset += written.bytesWritten;
        }
      }
      await output.sync();
      if (length !== attachment.sizeBytes) throw new Error("Attachment download size mismatch");
      if (hash.digest("hex") !== attachment.sha256) throw new Error("Attachment checksum mismatch");
      await setPrivateHandleMode(output, 0o444);
      const beforeRename = await output.stat();
      input.signal.throwIfAborted();
      await rename(temporary, path);
      installed = true;
      // Rename can change ctime. Record the installed identity through our descriptor.
      const stat = await output.stat();
      if (
        (stat.mode & 0o777) === 0o444 &&
        stat.size === attachment.sizeBytes &&
        stat.mtimeMs === beforeRename.mtimeMs
      )
        this.#verifiedFiles.set(path, verifiedFile(attachment.sha256, stat));
    } finally {
      await output.close().catch(() => undefined);
      if (!installed) await rm(temporary, { force: true });
    }
  }

  async #verifyCachedFile(
    path: string,
    attachment: ReadyRunnerAttachment,
    signal: AbortSignal,
  ): Promise<boolean> {
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag(),
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ELOOP") return undefined;
      throw error;
    });
    if (!handle) return false;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o444 || stat.size !== attachment.sizeBytes)
        return false;
      const sha256 = attachment.sha256;
      const previous = this.#verifiedFiles.get(path);
      if (previous && matchesVerifiedFile(previous, sha256, stat)) return true;

      const hash = createHash("sha256");
      const buffer = Buffer.alloc(64 * 1024);
      let remaining = stat.size;
      while (remaining > 0) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(remaining, buffer.length));
        if (bytesRead === 0) return false;
        hash.update(buffer.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      const verified = verifiedFile(sha256, stat);
      if (
        hash.digest("hex") !== sha256 ||
        !matchesVerifiedFile(verified, sha256, await handle.stat())
      )
        return false;
      this.#verifiedFiles.set(path, verified);
      return true;
    } finally {
      await handle.close();
    }
  }

  async #request(path: string, input: AttachmentPreparation) {
    input.signal.throwIfAborted();
    const response = await this.#hostTransport.request(path, {
      headers: { authorization: `Bearer ${input.token()}` },
      signal: input.signal,
    });
    const status = response.statusCode ?? 0;
    if (status === 200) return response;
    response.destroy();
    throw new HostTransportError({
      kind: [502, 503, 504, 530].includes(status) ? "gateway" : "refused",
      method: "GET",
      origin: this.#hostTransport.origin.origin,
      route: path.split("?")[0]!,
      status,
    });
  }
}

/** The user's file name as one path segment of at most 255 bytes, extension kept. */
export function attachmentFileName(name: string): string {
  const cleaned = name.replace(/[/\\\p{Cc}]/gu, "_").trim();
  const safe = cleaned === "" || cleaned === "." || cleaned === ".." ? "attachment" : cleaned;
  if (Buffer.byteLength(safe, "utf8") <= 255) return safe;
  const extension = extname(safe).slice(0, 16);
  let stem = safe.slice(0, safe.length - extension.length);
  while (Buffer.byteLength(stem + extension, "utf8") > 255) stem = stem.slice(0, -1);
  return stem + extension;
}
