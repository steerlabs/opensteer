import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { arrivedCopy, packTree, unpackTree } from "@opensteer/deployment-archive";
import {
  agentHomePackPartBytes,
  AgentHomeSeedIdSchema,
  type AgentHomeSeedId,
  type HostHomeFileRequest,
  type RunFileTransfer,
  type RunFileTransferBinding,
  type RunnerHomeFileData,
} from "@opensteer/protocol";
import {
  ensurePrivateDirectory,
  noFollowFlag,
  setPrivateDirectoryMode,
  syncDirectory,
} from "@opensteer/shared/privateFiles";
import { z } from "zod";

/**
 * Agent home's handover to this computer, when Opensteer moved to a Home whose Agent home lives
 * on another machine: the Host keeps the archive's Agent home until its main Runner has it.
 *
 * The handover is placed once and only into an Agent home with nothing in it, never over a file. An
 * Agent home already here, from when Opensteer last ran on this computer, is set aside beside it.
 * Everything waits in a staging folder inside Agent home, or beside it when a move's copy brought it
 * (one filesystem, so each top-level entry moves by rename), until the whole tree arrived and proved
 * itself. A journal in this Runner's own data names what moves, so an interrupted placement resumes
 * without ever taking a file it did not bring for its own, and a marker there says the handover is
 * done, so asking again changes nothing.
 */
export class AgentHomeHandoverError extends Error {
  readonly code: "conflict" | "unavailable";
  constructor(code: AgentHomeHandoverError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentHomeHandoverError";
    this.code = code;
  }
}

const JournalSchema = z.strictObject({
  names: z.array(z.string().min(1).max(1_024)).max(1_000_000),
  directoryModes: z
    .array(
      z.strictObject({
        segments: z.array(z.string().min(1).max(1_024)).min(1).max(4_096),
        mode: z.number().int().min(0).max(0o777),
      }),
    )
    .max(10_000_000),
});
type Journal = z.infer<typeof JournalSchema>;

function stagingName(seedId: AgentHomeSeedId): string {
  return `.opensteer-handover-${seedId}`;
}
function handoverState(dataDirectory: string): string {
  return join(dataDirectory, "agent-home-handovers");
}
function markerPath(dataDirectory: string, seedId: AgentHomeSeedId): string {
  return join(handoverState(dataDirectory), `${seedId}.placed`);
}
function journalPath(dataDirectory: string, seedId: AgentHomeSeedId): string {
  return join(handoverState(dataDirectory), `${seedId}.placing.json`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Written whole and synced, then renamed into place: never seen half written. */
async function writeDurable(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(
    temporary,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
    0o600,
  );
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  await syncDirectory(join(path, ".."));
}

function notEmpty(agentHome: string, name: string): AgentHomeHandoverError {
  return new AgentHomeHandoverError(
    "conflict",
    `Agent home ${agentHome} on this computer already holds ${JSON.stringify(name)}; Opensteer only moves its Agent home into an empty one. Move its contents aside and reconnect.`,
  );
}

/**
 * Renames an Agent home that is in the way to `<Agent home>.before-<handover>`, as a Mac does. Only
 * the last one is kept: Opensteer took the content of each along when it moved away, and this
 * computer's disk has to hold the copy that comes too. An older one is known by its marker, the
 * handover it made room for was placed here; any other folder with such a name is not ours.
 */
async function setAside(
  agentHome: string,
  seedId: AgentHomeSeedId,
  dataDirectory: string,
): Promise<void> {
  const parent = dirname(agentHome);
  const label = `${basename(agentHome)}.before-`;
  const aside = join(parent, label + seedId);
  if (await exists(aside)) throw notEmpty(agentHome, (await readdir(agentHome))[0] ?? "");
  for (const name of await readdir(parent)) {
    if (!name.startsWith(label)) continue;
    const earlier = AgentHomeSeedIdSchema.safeParse(name.slice(label.length));
    if (earlier.success && (await exists(markerPath(dataDirectory, earlier.data))))
      await rm(join(parent, name), { recursive: true, force: true });
  }
  await rename(agentHome, aside);
  await ensurePrivateDirectory(agentHome);
  await syncDirectory(parent);
}

export interface AgentHomeHandoverInput {
  /** The canonical Agent home on this computer, already created. */
  readonly agentHome: string;
  readonly seedId: AgentHomeSeedId;
  /** This Runner's own data directory, never inside Agent home. */
  readonly dataDirectory: string;
  /** The handover's tree, as the Host serves it (`packTree` format). */
  readonly fetch: (signal: AbortSignal) => Promise<AsyncIterable<Uint8Array>>;
  /** The archive whose copy brought the tree here before Opensteer moved: nothing is fetched. */
  readonly arrivedBy?: string | undefined;
  readonly signal: AbortSignal;
}

/** Places the Host's handover into Agent home once; `already-placed` when an earlier call did. */
export async function applyAgentHomeHandover(
  input: AgentHomeHandoverInput,
): Promise<"placed" | "already-placed"> {
  const { agentHome, dataDirectory, seedId, signal } = input;
  await ensurePrivateDirectory(handoverState(dataDirectory));
  const marker = markerPath(dataDirectory, seedId);
  const journalFile = journalPath(dataDirectory, seedId);
  const arrival = input.arrivedBy ? agentHomeArrival(agentHome, input.arrivedBy) : undefined;
  const fetching = join(agentHome, stagingName(seedId));
  const staging = arrival?.directories["agent-home"] ?? fetching;
  const clear = async () => {
    await clearArrivals(agentHome);
    await rmdir(fetching).catch(() => undefined);
  };
  if (await exists(marker)) {
    // Placed before; only an emptied staging folder of ours may be left.
    await clear();
    return "already-placed";
  }
  signal.throwIfAborted();
  let journal: Journal | undefined;
  const journalText = await readFile(journalFile, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (journalText !== undefined) journal = JournalSchema.parse(JSON.parse(journalText));
  // A move that did without its copies in the end took everything in its archive.
  await clearArrivals(agentHome, arrival?.folder);
  const others = async () =>
    (await readdir(agentHome)).filter((name) => name !== stagingName(seedId));
  if (!journal) {
    const copy = arrival && (await arrivedCopy(arrival));
    if (arrival && !copy)
      throw new AgentHomeHandoverError(
        "unavailable",
        "Agent home has not all arrived on this computer yet",
      );
    // Nothing of this handover was placed: whatever staging is left is an unfinished fetch.
    await rm(fetching, { recursive: true, force: true });
    if ((await others()).length > 0) await setAside(agentHome, seedId, dataDirectory);
    signal.throwIfAborted();
    const { directoryModes } = copy ?? (await fetchTree(input, fetching));
    signal.throwIfAborted();
    // Another writer put something in Agent home meanwhile: still nothing is overwritten.
    for (const name of await others()) throw notEmpty(agentHome, name);
    journal = {
      names: (await readdir(staging)).sort(),
      directoryModes: directoryModes
        .filter((entry) => entry.segments.length > 0)
        .map(({ segments, mode }) => ({ segments: [...segments], mode })),
    };
    await writeDurable(journalFile, JSON.stringify(journal));
  } else {
    // Resuming a placement: only entries this handover brought may already be in place.
    const brought = new Set(journal.names);
    for (const name of await others()) if (!brought.has(name)) throw notEmpty(agentHome, name);
  }
  const remaining = (await exists(staging)) ? new Set(await readdir(staging)) : new Set<string>();
  for (const name of journal.names) {
    signal.throwIfAborted();
    const target = join(agentHome, name);
    if (!remaining.has(name)) {
      if (!(await exists(target)))
        throw new AgentHomeHandoverError(
          "conflict",
          `${JSON.stringify(name)} left Agent home while Opensteer was moving it in`,
        );
      continue;
    }
    if (await exists(target)) throw notEmpty(agentHome, name);
    await rename(join(staging, name), target);
  }
  await syncDirectory(agentHome);
  // Deepest first, so a read-only parent never blocks its children.
  for (const { segments, mode } of journal.directoryModes)
    await setPrivateDirectoryMode(join(agentHome, ...segments), mode).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  await writeDurable(marker, `${JSON.stringify({ seedId, placedAt: new Date().toISOString() })}\n`);
  await rm(journalFile, { force: true });
  await clear();
  return "placed";
}

async function fetchTree(input: AgentHomeHandoverInput, staging: string) {
  const tree = await input.fetch(input.signal);
  try {
    return await unpackTree(tree, "agent-home", staging);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

const arrivingFolder = /^\.arriving-arc_[0-9a-f-]{36}$/u;

/** Removes what copies brought, but for the folder of the one that is still wanted. */
export async function clearArrivals(agentHome: string, wanted?: string): Promise<void> {
  const [parent, home] = [dirname(agentHome), basename(agentHome)];
  for (const name of await readdir(parent))
    if (
      name.startsWith(home) &&
      arrivingFolder.test(name.slice(home.length)) &&
      join(parent, name) !== wanted
    )
      await rm(join(parent, name), { recursive: true, force: true });
}

/**
 * Where a move's Agent home arrives on this computer while the person still works on the old one:
 * beside the Agent home here, which may still hold an earlier stay's, and on its file system.
 */
export function agentHomeArrival(agentHome: string, archiveId: string) {
  const folder = `${agentHome}.arriving-${archiveId}`;
  if (!arrivingFolder.test(folder.slice(agentHome.length)))
    throw new TypeError("Not an archive's id");
  return {
    folder,
    directories: { "agent-home": join(folder, "tree") },
    stateDirectory: join(folder, "state"),
  };
}

interface PackSession {
  readonly exportId: string;
  readonly spool: string;
  readonly iterator: AsyncIterator<Buffer>;
  readonly hash: ReturnType<typeof createHash>;
  pending: Buffer;
  done: boolean;
  nextPart: number;
  idle?: NodeJS.Timeout;
}

export type AgentHomePackRequest = Extract<
  HostHomeFileRequest,
  { readonly type: "host.home-files.pack" }
>;

export interface AgentHomePackUpload {
  upload(
    transfer: RunFileTransfer,
    file: {
      readonly body: AsyncIterable<Uint8Array>;
      readonly size: number;
      readonly name: string;
    },
    signal: AbortSignal,
    binding: RunFileTransferBinding,
  ): Promise<void>;
}

/**
 * Gives the Host Agent home as one `packTree` stream cut into parts, each small enough for one
 * request: one copy at a time, read as the archive reads a tree (each file one version of it).
 * A copy that is not asked for its next part in time, or is replaced by another, ends.
 */
export class AgentHomePacker {
  readonly #dataDirectory: string;
  readonly #idleMs: number;
  #session: PackSession | undefined;

  constructor(options: { readonly dataDirectory: string; readonly idleMs?: number }) {
    this.#dataDirectory = options.dataDirectory;
    this.#idleMs = options.idleMs ?? 5 * 60_000;
  }

  async pack(
    agentHome: string,
    request: AgentHomePackRequest,
    transfers: AgentHomePackUpload,
    signal: AbortSignal,
  ): Promise<Extract<RunnerHomeFileData, { readonly kind: "pack" }>> {
    let session = this.#session;
    if (request.part === 0) {
      if (session) await this.#end(session);
      session = await this.#start(agentHome, request.exportId);
    } else if (session?.exportId !== request.exportId || session.nextPart !== request.part) {
      throw new AgentHomeHandoverError(
        "conflict",
        "This copy of Agent home is no longer being read; start it again",
      );
    }
    clearTimeout(session.idle);
    try {
      while (!session.done && session.pending.byteLength <= agentHomePackPartBytes) {
        signal.throwIfAborted();
        const next = await session.iterator.next();
        if (next.done) session.done = true;
        else session.pending = Buffer.concat([session.pending, next.value]);
      }
      const bytes = session.pending.subarray(0, agentHomePackPartBytes);
      session.pending = session.pending.subarray(bytes.byteLength);
      const eof = session.done && session.pending.byteLength === 0;
      session.hash.update(bytes);
      await transfers.upload(
        request.transfer,
        {
          body: (async function* () {
            yield bytes;
          })(),
          size: bytes.byteLength,
          name: `agent-home-${request.part}.tar`,
        },
        signal,
        request,
      );
      session.nextPart += 1;
      if (eof) {
        await this.#end(session);
        return {
          kind: "pack",
          part: request.part,
          bytes: bytes.byteLength,
          eof,
          sha256: session.hash.digest("hex"),
        };
      }
      session.idle = setTimeout(() => void this.#end(session), this.#idleMs);
      session.idle.unref?.();
      return { kind: "pack", part: request.part, bytes: bytes.byteLength, eof };
    } catch (error) {
      await this.#end(session);
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#session) await this.#end(this.#session);
  }

  async #start(agentHome: string, exportId: string): Promise<PackSession> {
    const root = join(this.#dataDirectory, "agent-home-pack");
    await ensurePrivateDirectory(root);
    // A copy that was cut off left only spooled pieces of itself here.
    for (const name of await readdir(root))
      await rm(join(root, name), { recursive: true, force: true });
    const spool = join(root, randomUUID());
    await mkdir(spool, { mode: 0o700 });
    const session: PackSession = {
      exportId,
      spool,
      iterator: packTree("agent-home", agentHome, spool)[Symbol.asyncIterator](),
      hash: createHash("sha256"),
      pending: Buffer.alloc(0),
      done: false,
      nextPart: 0,
    };
    this.#session = session;
    return session;
  }

  async #end(session: PackSession): Promise<void> {
    clearTimeout(session.idle);
    if (this.#session === session) this.#session = undefined;
    await session.iterator.return?.(undefined).catch(() => undefined);
    await rm(session.spool, { recursive: true, force: true }).catch(() => undefined);
  }
}
