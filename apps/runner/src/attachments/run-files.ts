import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { NativeFsHelper } from "@opensteer/shared/files/native-fs-helper";
import {
  ensurePrivateDirectory,
  noFollowFlag,
  setPrivateHandleMode,
} from "@opensteer/shared/privateFiles";
import {
  runFileMaxBytes,
  runFileMaxPerCall,
  runFileNameHeader,
  runFileProofHeader,
  runFileTransferContentType,
  runFileTransferPath,
  type RunFileExecution,
  type RunFileTransfer,
  type ComputerAppFiles,
} from "@opensteer/protocol";
import type { HostTransport } from "@opensteer/runner-client";
import { renameExclusive } from "../folders/rename-exclusive.js";
import { attachmentFileName } from "./attachment-cache.js";
import { ComputerAppError, type ComputerAppValue } from "../computer-apps/provider.js";

export class RunFileError extends Error {}

export interface RunFileAccess {
  readonly roots: readonly string[];
  readonly directory: string;
  readonly signal: AbortSignal;
}
export interface RunFilePort {
  withRunFiles<T>(
    execution: RunFileExecution,
    signal: AbortSignal,
    work: (access: RunFileAccess) => Promise<T>,
  ): Promise<T>;
}
/** The file a plugin hands over, in the answer of a tool that gives one. */
const handedOver = z.object({
  file: z.string().min(1),
  name: z.string(),
  mediaType: z.string(),
  sizeBytes: z.number().int().nonnegative().max(runFileMaxBytes),
});
const within = (root: string, path: string): boolean => {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
};
/** Where one plugin's files cross between it and this Runner. */
export interface PluginFileFolders {
  /** What it is sent is put here, in a private folder of its own that goes with the call. */
  readonly given: string;
  /** What it hands over is taken from here, wherever its answer points; null when it has no folder. */
  readonly taken: string | null;
}
interface RunFilesOptions {
  readonly dataDirectory: string;
  readonly helperBinary: string;
  readonly hostTransport: HostTransport;
  readonly port?: RunFilePort;
  readonly proof?: (id: string, method: "GET" | "PUT") => string | undefined;
}

export class RunFiles {
  readonly #native: NativeFsHelper;
  readonly options: RunFilesOptions;
  constructor(options: RunFilesOptions) {
    this.options = options;
    this.#native = new NativeFsHelper({
      binary: options.helperBinary,
      rootPolicy: "managed-local",
      timeoutMilliseconds: 120_000,
    });
  }
  /** A folder of one call's own in `root`, gone when the call is over. */
  async #folder<T>(root: string, work: (directory: string) => Promise<T>): Promise<T> {
    await ensurePrivateDirectory(root);
    // A plugin may refuse a path with a link in it, as the Mac's Messages does.
    const directory = join(await realpath(root), randomUUID());
    await mkdir(directory, { mode: 0o700 });
    try {
      return await work(directory);
    } finally {
      // Never let cleanup replace the call's own answer.
      await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    }
  }
  async source(path: string, access: RunFileAccess) {
    access.signal.throwIfAborted();
    if (path.split(/[\\/]/u).includes(".."))
      throw new RunFileError("Choose a file inside this task's Workspace.");
    const absolute = resolve(access.roots[0] ?? ".", path);
    const root = access.roots.find((root) => within(root, absolute));
    if (!root || within(resolve(this.options.dataDirectory), absolute))
      throw new RunFileError("Choose a file inside this task's Workspace or attachment directory.");
    return await this.#read(root, absolute, access.signal);
  }
  /** One regular file under `root`, no link on the way to it followed. */
  async #read(root: string, absolute: string, signal: AbortSignal) {
    const expectedRootIdentity = await this.#native.directoryIdentity({ root, path: "." }, signal);
    const source = {
      root,
      expectedRootIdentity,
      pathSegmentsBase64: relative(root, absolute)
        .split(sep)
        .map((part) => Buffer.from(part).toString("base64url")),
    };
    const download = await this.#native.filesDownload({ ...source, offset: 0, length: 0 }, signal);
    if (download.length > runFileMaxBytes) {
      download.stream.destroy();
      throw new RunFileError("Choose a file smaller than 2 GiB.");
    }
    return {
      source: {
        ...source,
        expectedFileRevision: download.metadata.revision,
        offset: 0,
        maxBytes: 1,
      },
      body: download.stream,
      size: download.length,
      name: attachmentFileName(basename(absolute)),
    };
  }
  async #removeExport(
    path: string,
    source: Parameters<NativeFsHelper["filesReadRange"]>[0],
    signal: AbortSignal,
  ) {
    const before = await lstat(path, { bigint: true });
    // Check the open file's revision, including its identity and change time, inside the same root.
    await this.#native.filesReadRange(source, signal);
    // Claim the name before unlinking. If another export won the race, put it back exclusively.
    const parent = dirname(path);
    const claimed = join(parent, ".export-" + randomUUID());
    await rename(path, claimed);
    const after = await lstat(claimed, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs
    ) {
      await renameExclusive(this.options.helperBinary, claimed, path);
      return;
    }
    await rm(claimed);
    if (parent !== source.root) await rmdir(parent);
  }
  #authorization(transfer: RunFileTransfer, method: "GET" | "PUT") {
    const proof = this.options.proof?.(transfer.id, method);
    return {
      authorization: `Bearer ${transfer.token}`,
      ...(proof ? { [runFileProofHeader]: proof } : {}),
    };
  }
  async download(transfer: RunFileTransfer, signal: AbortSignal) {
    const response = await this.options.hostTransport.request(runFileTransferPath(transfer.id), {
      headers: this.#authorization(transfer, "GET"),
      signal,
    });
    try {
      if (response.statusCode !== 200)
        throw new RunFileError("File transfer expired; retry the app request.");
      const size = Number(response.headers["content-length"]);
      if (!Number.isSafeInteger(size) || size < 0 || size > runFileMaxBytes)
        throw new RunFileError("The transferred file must be smaller than 2 GiB.");
      const encoded = response.headers[runFileNameHeader];
      if (typeof encoded !== "string")
        throw new RunFileError("The transferred file has no name; retry the request.");
      return { body: response, size, name: attachmentFileName(decodeURIComponent(encoded)) };
    } catch (error) {
      response.destroy();
      throw error;
    }
  }
  async upload(
    transfer: RunFileTransfer,
    file: { body: AsyncIterable<Uint8Array>; size: number; name: string },
    signal: AbortSignal,
  ) {
    const response = await this.options.hostTransport.request(runFileTransferPath(transfer.id), {
      method: "PUT",
      headers: {
        ...this.#authorization(transfer, "PUT"),
        "content-type": runFileTransferContentType,
        "content-length": String(file.size),
        [runFileNameHeader]: encodeURIComponent(file.name),
      },
      signal,
      upload: bounded(file.body, file.size, signal),
    });
    response.resume();
    if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300)
      throw new RunFileError("File transfer failed; retry the app request.");
  }
  async install(
    file: { body: AsyncIterable<Uint8Array>; size: number; name: string },
    directory: string,
    signal: AbortSignal,
    readonly = true,
  ): Promise<string> {
    signal.throwIfAborted();
    const folder = join(directory, randomUUID());
    await ensurePrivateDirectory(folder);
    if (signal.aborted) {
      await rm(folder, { force: true, recursive: true });
      signal.throwIfAborted();
    }
    const path = join(folder, attachmentFileName(file.name));
    const temporary = join(folder, ".partial");
    const output = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag(),
      0o600,
    );
    try {
      for await (const chunk of bounded(file.body, file.size, signal)) {
        let offset = 0;
        while (offset < chunk.length) {
          const result = await output.write(chunk, offset, chunk.length - offset);
          if (!result.bytesWritten) throw new RunFileError("File copy stalled; retry the request.");
          offset += result.bytesWritten;
        }
      }
      await output.sync();
      await setPrivateHandleMode(output, readonly ? 0o444 : 0o600);
      signal.throwIfAborted();
      await rename(temporary, path);
      return path;
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    } finally {
      await output.close();
    }
  }
  /**
   * One plugin call that moves files. The files a task sends are copied where the plugin can read
   * them, and `call` gets the arguments with those copies' paths. A file the plugin hands over is
   * taken from its folder and given to the task.
   */
  async callPlugin(
    message: {
      readonly arguments: Readonly<Record<string, ComputerAppValue>>;
      readonly files: ComputerAppFiles;
    },
    move: "receive" | "send",
    folders: PluginFileFolders,
    signal: AbortSignal,
    call: (
      args: Readonly<Record<string, ComputerAppValue>>,
      signal: AbortSignal,
    ) => Promise<ComputerAppValue>,
  ): Promise<ComputerAppValue> {
    const { files } = message;
    let dispatched = false;
    const send = async (access?: RunFileAccess): Promise<ComputerAppValue> =>
      await this.#folder(folders.given, async (directory) => {
        const linked = access?.signal ?? signal;
        const names: string[] = [];
        const add = async (file: {
          body: AsyncIterable<Uint8Array>;
          size: number;
          name: string;
        }) => {
          const installed = await this.install(file, directory, linked, false);
          // Let the destination disk decide which spellings name the same file before
          // rename can replace a previous copy (case and composed accents on a Mac).
          const taken = [...names];
          for (;;) {
            const name = stagedFileName(file.name, taken);
            const target = join(directory, name);
            try {
              await (await open(target, "wx", 0o600)).close();
            } catch (error) {
              if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
                throw error;
              taken.push(name);
              continue;
            }
            await rename(installed, target);
            await rmdir(dirname(installed));
            names.push(name);
            break;
          }
        };
        if ("transfers" in files) {
          for (const transfer of files.transfers) await add(await this.download(transfer, linked));
        } else {
          if (!access) throw new RunFileError("Send files from a running task.");
          const paths = z
            .array(z.string())
            .max(runFileMaxPerCall)
            .parse(message.arguments.files ?? []);
          for (const path of paths) await add(await this.source(path, access));
        }
        linked.throwIfAborted();
        dispatched = true;
        const given = names.map((name) => join(directory, name));
        return await call({ ...message.arguments, files: given }, linked);
      });
    const receive = async (access?: RunFileAccess): Promise<ComputerAppValue> => {
      const linked = access?.signal ?? signal;
      if (folders.taken === null)
        throw new RunFileError("This plugin has no folder to hand a file over from.");
      await ensurePrivateDirectory(folders.taken);
      const info = handedOver.parse(await call(message.arguments, linked));
      linked.throwIfAborted();
      const root = await realpath(folders.taken);
      if (!isAbsolute(info.file) || info.file === root || !within(root, info.file))
        throw new RunFileError("The plugin returned a file outside its own folder.");
      const file = await this.#read(root, info.file, linked);
      try {
        if (file.size !== info.sizeBytes)
          throw new RunFileError("The plugin returned an incomplete file; retry the request.");
        const metadata = {
          name: attachmentFileName(info.name),
          mediaType: info.mediaType,
          sizeBytes: info.sizeBytes,
        };
        let path: string | undefined;
        if ("transfers" in files) {
          if (files.transfers.length !== 1)
            throw new RunFileError("Export needs one file transfer.");
          await this.upload(files.transfers[0]!, { ...file, name: metadata.name }, linked);
        } else {
          if (!access) throw new RunFileError("Export files from a running task.");
          path = await this.install(
            { ...file, name: metadata.name },
            join(access.directory, "exports"),
            linked,
          );
        }
        // Cleanup is best effort once the destination has accepted the file.
        await this.#removeExport(info.file, file.source, linked).catch(() => undefined);
        return path === undefined ? metadata : { ...metadata, path };
      } finally {
        file.body.destroy();
      }
    };
    const work = move === "send" ? send : receive;
    try {
      if ("transfers" in files) return await work();
      if (!this.options.port)
        throw new RunFileError(
          "This computer cannot deliver files to a task; use an execution Runner.",
        );
      return await this.options.port.withRunFiles(files.run, signal, work);
    } catch (error) {
      if (error instanceof ComputerAppError) throw error;
      if (dispatched)
        throw new ComputerAppError(
          "outcome-unknown",
          "The send may already have happened. Check the conversation before trying again.",
        );
      if (error instanceof RunFileError) throw new ComputerAppError("failed", error.message);
      throw new ComputerAppError(
        "failed",
        "The file could not be moved. Check that it is a regular file inside this task's Workspace, is smaller than 2 GiB, and retry from the current task.",
      );
    }
  }
}
/** The name the recipient sees, made unique within one send and short enough for the helper. */
export function stagedFileName(name: string, taken: readonly string[]): string {
  const safe = attachmentFileName(name);
  const extension = extname(safe).slice(0, 16);
  const stem = safe.slice(0, safe.length - extension.length);
  for (let copy = 1; ; copy += 1) {
    const suffix = copy === 1 ? "" : ` ${copy}`;
    let base = stem;
    while (base && Buffer.byteLength(base + suffix + extension, "utf8") > stagedNameMaxBytes)
      base = base.slice(0, -1);
    const candidate = `${base || "file"}${suffix}${extension}`;
    if (!taken.includes(candidate)) return candidate;
  }
}
const stagedNameMaxBytes = 200;
async function* bounded(body: AsyncIterable<Uint8Array>, size: number, signal: AbortSignal) {
  if (size > runFileMaxBytes) throw new RunFileError("Choose a file smaller than 2 GiB.");
  let total = 0;
  for await (const chunk of body) {
    signal.throwIfAborted();
    total += chunk.byteLength;
    if (total > size || total > runFileMaxBytes)
      throw new RunFileError("File size changed; retry the request.");
    yield chunk;
  }
  signal.throwIfAborted();
  if (total !== size) throw new RunFileError("File transfer was incomplete; retry the request.");
}
