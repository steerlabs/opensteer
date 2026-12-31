import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OpensteerError, type RunnerId } from "@opensteer/core";
import { ArchiveIdSchema, packTree } from "@opensteer/deployment-archive";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import type { DatabaseSchema } from "@opensteer/database";
import {
  agentHomePackPartBytes,
  agentHomeTransferCapability,
  type AgentHomeHandoverOffer,
  type AgentHomeSeedId,
  type HostHomeFileRequest,
  type RunFileTransfer,
  type RunFileTransferBinding,
  type RunnerConnectionFence,
  type RunnerHomeFileResult,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { z } from "zod";
import { archivedTreeDeletions } from "./archived-tree-deletions.js";

/**
 * Where a Home whose Agent home lives on its own personal Linux computer keeps a moved-in Agent
 * home until that computer has it. Nothing reads it as Agent home: it is only ever handed over.
 */
export function agentHomeHandoverDirectory(dataDirectory: string): string {
  return join(resolve(dataDirectory), "agent-home-handover");
}

/** Says that a move's Agent home went straight to that computer, and by which archive's copy. */
function agentHomeArrivalFile(dataDirectory: string): string {
  return join(resolve(dataDirectory), "agent-home-arrival.json");
}

const ArrivalSchema = z.strictObject({ archiveId: ArchiveIdSchema });

export async function recordAgentHomeArrival(
  dataDirectory: string,
  archiveId: string,
): Promise<void> {
  const file = agentHomeArrivalFile(dataDirectory);
  const next = `${file}.next`;
  await rm(next, { force: true });
  const handle = await open(next, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(ArrivalSchema.parse({ archiveId })));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(next, file);
  await syncDirectory(resolve(dataDirectory));
}

/** The archive whose copy brought Agent home, until the main computer has it in place; else null. */
export async function arrivedAgentHome(dataDirectory: string): Promise<string | null> {
  const text = await readFile(agentHomeArrivalFile(dataDirectory), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  return text === null ? null : ArrivalSchema.parse(JSON.parse(text)).archiveId;
}

/** One handover per adoption of this Opensteer: each adoption takes the next epoch. */
export function agentHomeSeedId(deploymentId: string, epoch: number): AgentHomeSeedId {
  const digest = createHash("sha256").update(`${deploymentId}:${epoch}`).digest("base64url");
  return `ahs_${digest.slice(0, 32)}`;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Adoption marks an existing binding for replacement. A transfer can also originate
// before the first main ever connected. In that case there is no settings row to
// mark, but the adopted deployment still has an incoming tree and a new epoch.
export async function agentHomeHandoverPending(database: Kysely<DatabaseSchema>) {
  const settings = await database
    .selectFrom("personalSettings")
    .select("agentHomeRebind")
    .where("singletonKey", "=", "personal")
    .executeTakeFirst();
  if (settings) return settings.agentHomeRebind;
  const deployment = await database
    .selectFrom("deployments")
    .select("epoch")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  return deployment.epoch > 1;
}

export type AgentHomeHandoverState =
  /** Agent home is the bound computer's: nothing waits here. */
  | { readonly kind: "none" }
  /** Opensteer moved here and its Agent home waits for the main computer. */
  | {
      readonly kind: "pending";
      readonly seedId: AgentHomeSeedId;
      /** It is on that computer already, brought by this archive's copy; else it waits here. */
      readonly arrivedBy: string | null;
    }
  /** Opensteer moved here without keeping its Agent home for the main computer. */
  | { readonly kind: "missing" };

const offerLifetimeMs = 60 * 60_000;

/**
 * The Host's half of moving Agent home onto a main computer on another machine, or onto this one when
 * a move's copy brought it beside its place. The welcome
 * offers the waiting copy to the deployment's main Runner with a token; that Runner fetches it,
 * places it into its empty Agent home and reports Agent home naming the handover. Only then is
 * Agent home bound to that computer, and only then does the copy here go.
 */
export class AgentHomeHandover {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #dataDirectory: string;
  readonly #now: () => number;
  #offer:
    | {
        readonly runnerId: RunnerId;
        readonly seedId: AgentHomeSeedId;
        readonly token: Buffer;
        expiresAt: number;
      }
    | undefined;

  constructor(options: {
    readonly database: Kysely<DatabaseSchema>;
    readonly dataDirectory: string;
    readonly now?: () => number;
  }) {
    this.#database = options.database;
    this.#dataDirectory = resolve(options.dataDirectory);
    this.#now = options.now ?? Date.now;
  }

  get directory(): string {
    return agentHomeHandoverDirectory(this.#dataDirectory);
  }

  async state(): Promise<AgentHomeHandoverState> {
    if (!(await agentHomeHandoverPending(this.#database))) return { kind: "none" };
    const arrivedBy = await arrivedAgentHome(this.#dataDirectory);
    if (arrivedBy === null && !(await isDirectory(this.directory))) return { kind: "missing" };
    const deployment = await this.#database
      .selectFrom("deployments")
      .select(["id", "epoch"])
      .where("singletonKey", "=", "primary")
      .executeTakeFirstOrThrow();
    return {
      kind: "pending",
      seedId: agentHomeSeedId(deployment.id, deployment.epoch),
      arrivedBy,
    };
  }

  /**
   * A fresh offer for this main Runner's connection, replacing any earlier one; null when
   * nothing waits. The caller has checked that it is the deployment's own main Runner.
   */
  async offer(runnerId: RunnerId): Promise<AgentHomeHandoverOffer | null> {
    const state = await this.state();
    if (state.kind !== "pending") return null;
    const token = randomBytes(32).toString("base64url");
    this.#offer = {
      runnerId,
      seedId: state.seedId,
      token: Buffer.from(token, "utf8"),
      expiresAt: this.#now() + offerLifetimeMs,
    };
    return {
      seedId: state.seedId,
      token,
      ...(state.arrivedBy === null ? {} : { arrivedBy: state.arrivedBy }),
    };
  }

  /** The waiting copy as one tree, for the holder of the current offer. */
  async open(seedId: string, presented: string): Promise<AsyncIterable<Buffer>> {
    const offer = this.#offer;
    const actual = Buffer.from(presented, "utf8");
    if (
      !offer ||
      offer.seedId !== seedId ||
      offer.expiresAt < this.#now() ||
      actual.byteLength !== offer.token.byteLength ||
      !timingSafeEqual(actual, offer.token)
    )
      throw new OpensteerError({ code: "forbidden", message: "This handover is not available." });
    const state = await this.state();
    if (state.kind !== "pending" || state.seedId !== seedId || state.arrivedBy !== null)
      throw new OpensteerError({
        code: "conflict",
        message: "Agent home was already handed over.",
      });
    // Kept while the computer tries again on this connection.
    offer.expiresAt = this.#now() + offerLifetimeMs;
    const directory = this.directory;
    const spool = await mkdtemp(join(this.#dataDirectory, ".agent-home-handover-spool-"));
    return (async function* () {
      try {
        yield* packTree("agent-home", directory, spool);
      } finally {
        await rm(spool, { recursive: true, force: true });
      }
    })();
  }

  /**
   * Whether a main Runner's Agent home report may bind Agent home to it: `none` when no handover
   * is involved, `acknowledged` when it names the waiting handover, `refused` otherwise.
   */
  async acknowledge(seedId: string | undefined): Promise<"none" | "acknowledged" | "refused"> {
    const state = await this.state();
    if (state.kind === "none") return "none";
    if (state.kind === "missing") return "refused";
    return seedId === state.seedId ? "acknowledged" : "refused";
  }

  /** The copy here goes once Agent home is bound elsewhere; never while an export reads trees. */
  async discard(): Promise<void> {
    this.#offer = undefined;
    if ((await this.state()).kind !== "none") return;
    await archivedTreeDeletions.delete(() => rm(this.directory, { recursive: true, force: true }));
    await rm(agentHomeArrivalFile(this.#dataDirectory), { force: true });
  }
}

type PackRequest = Omit<
  Extract<HostHomeFileRequest, { readonly type: "host.home-files.pack" }>,
  keyof RunnerConnectionFence | "requestId"
>;

/**
 * A backup or a move may be the first request since the personal computer slept. Ask once,
 * through the same enrollment and manual-stop checks as an owner wake. A socket alone is not
 * enough: wait for the main computer to confirm its Agent home on this connection, before
 * starting the database dump. A waiting or failed read must never select a different source.
 */
export async function prepareAgentHomeCopy(
  registry: {
    identityForRunner(id: RunnerId): { readonly capabilities: readonly string[] } | undefined;
    isAgentHomeReady(id: RunnerId): boolean;
  },
  runnerId: RunnerId,
  signal: AbortSignal,
  wake: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  if (!registry.identityForRunner(runnerId)) {
    try {
      await wake(deadline);
    } catch (error) {
      signal.throwIfAborted();
      // The Runner can reconnect between the first read and the wake check.
      if (!registry.identityForRunner(runnerId))
        throw unavailable(
          error instanceof OpensteerError
            ? error.message
            : "Opensteer couldn’t wake your computer to copy Agent home. Start it and try again.",
          error instanceof OpensteerError ? error : undefined,
        );
    }
  }
  for (;;) {
    signal.throwIfAborted();
    const identity = registry.identityForRunner(runnerId);
    if (identity && !identity.capabilities.includes(agentHomeTransferCapability))
      throw unavailable("Update Opensteer on your computer to copy Agent home.");
    if (identity && registry.isAgentHomeReady(runnerId)) return;
    if (deadline.aborted)
      throw unavailable(
        "Your computer didn’t finish connecting. Try the copy again when it’s online.",
      );
    await delay(250, undefined, { signal: deadline }).catch((error: unknown) => {
      if (!deadline.aborted) throw error;
    });
  }
}

export interface AgentHomePull {
  readonly relay: {
    open(maxBytes?: number): {
      readonly download: RunFileTransfer;
      readonly upload: RunFileTransfer;
      close(failure?: Error): void;
    };
    bind(
      transfer: RunFileTransfer,
      method: "PUT" | "GET",
      scope: RunFileTransferBinding,
      signal: AbortSignal,
    ): void;
    download(
      id: string,
      token: string,
      signal?: AbortSignal,
    ): Promise<{
      readonly sizeBytes: number;
      readonly stream: AsyncIterable<unknown>;
      readonly settled: (failure?: Error) => void;
    }>;
  };
  readonly request: (
    runnerId: RunnerId,
    request: PackRequest,
    signal: AbortSignal,
    bindTransfer: (binding: RunFileTransferBinding, signal: AbortSignal) => void,
  ) => Promise<RunnerHomeFileResult>;
}

function unavailable(message: string, cause?: OpensteerError): OpensteerError {
  return new OpensteerError({ code: "folder_unavailable", message, cause });
}

/**
 * Agent home as its main computer reads it now, one part at a time, as a `packTree` stream: what
 * a move or a backup carries when Agent home is on another machine. Any failure fails the copy;
 * nothing is ever read from anywhere else in its place.
 */
export async function* pullAgentHomeTree(
  pull: AgentHomePull,
  runnerId: RunnerId,
  signal: AbortSignal,
): AsyncGenerator<Buffer> {
  const exportId = randomUUID();
  const hash = createHash("sha256");
  for (let part = 0; ; part += 1) {
    signal.throwIfAborted();
    const transfer = pull.relay.open(agentHomePackPartBytes);
    let bytes: Buffer;
    let eof: boolean;
    let sha256: string | undefined;
    try {
      const receiving = (async () => {
        const incoming = await pull.relay.download(
          transfer.download.id,
          transfer.download.token,
          signal,
        );
        try {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of incoming.stream) {
            const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            size += piece.byteLength;
            if (size > incoming.sizeBytes) throw unavailable("Agent home's copy grew while sent");
            chunks.push(piece);
          }
          if (size !== incoming.sizeBytes) throw unavailable("Agent home's copy arrived cut short");
          incoming.settled();
          return Buffer.concat(chunks, size);
        } catch (error) {
          incoming.settled(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
      })();
      receiving.catch(() => undefined);
      const result = await pull.request(
        runnerId,
        { type: "host.home-files.pack", exportId, part, transfer: transfer.upload },
        signal,
        (binding, connectionSignal) =>
          pull.relay.bind(transfer.upload, "PUT", binding, connectionSignal),
      );
      if (!result.ok || result.data?.kind !== "pack" || result.data.part !== part)
        throw unavailable(
          result.message ??
            "The computer your agents run on couldn’t give Opensteer a copy of Agent home",
        );
      bytes = await receiving;
      if (bytes.byteLength !== result.data.bytes)
        throw unavailable("Agent home's copy changed size while sent");
      eof = result.data.eof;
      sha256 = result.data.sha256;
    } finally {
      transfer.close();
    }
    hash.update(bytes);
    yield bytes;
    if (eof) {
      if (sha256 !== hash.digest("hex")) throw unavailable("Agent home's copy arrived altered");
      return;
    }
  }
}
