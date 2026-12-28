import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { Transform, pipeline, type Readable } from "node:stream";
import {
  TransferCopyNameSchema,
  transferCopyNames,
  type TransferCopyName,
  type TransferTarget,
} from "@opensteer/control-plane-protocol/main-computer";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import type { DeploymentId } from "@opensteer/core";
import {
  CopyLostError,
  ServedCopy,
  copiedDatabaseRoot,
  copyAnswerHeader,
  copyContinuesRunsHeader,
  copyDatabaseHeader,
  copyMigrationHeader,
  copySameNameHeader,
  sameNamesIn,
  type CopyAnswer,
  type CopyPosition,
  type CopyProgress,
  type TreeCopySenderOptions,
} from "@opensteer/deployment-archive";
import { apiRead } from "@opensteer/shared/browserCookies";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  DatabaseAhead,
  type DatabaseAheadOptions,
  type DatabaseLooksSent,
} from "../transfer/database-ahead.js";
import { notFound, sameToken, transferFolder, writeFailureLasts } from "./transfer-archive.js";

/** What a move's copies are sealed and served with, from the move's record. */
export interface MoveCopyOffer {
  readonly transferId: string;
  readonly archiveId: string;
  /** Base64, as the move keeps it. */
  readonly dataKey: string;
  readonly downloadToken: string;
  /** The seal under which nothing changes here any more; null while everybody works. */
  readonly seal: string | null;
  /** Nobody has started the move yet (`MainComputerChange.copyAhead`). */
  readonly ahead?: true;
}

/** An answer has to begin before anything on the way gives up on it. */
const answerWithinMs = 25_000;

/** What follows a position in a copy, as this Host hands it on. */
export type CopyAnswerPart =
  | "making"
  | { readonly kind: "unchanged" | "complete" }
  | {
      readonly kind: "part";
      readonly digest: string;
      readonly sizeBytes: number;
      readonly final: boolean;
      /** The part's bytes from `start` on, for as long as `signal` says somebody wants them. */
      read(start: number, signal: AbortSignal): Promise<Readable>;
    };

/** Where one of a move's copies is made: here, or on the computer that has the files. */
export interface CopySource {
  readonly progress: CopyProgress;
  next(
    position: CopyPosition,
    state: Pick<MoveCopyOffer, "seal" | "ahead">,
  ): Promise<CopyAnswerPart>;
  /** Every look at the database up to the last under this seal, if it goes with this copy. */
  databaseLooks?(seal: string): Promise<DatabaseLooksSent | null>;
  /** Ends what is being read; the copy stays on disk for the next start. */
  close(): Promise<void>;
}

/** A copy of files on this computer, kept with its move (`transferFolder`). */
export async function localCopy(input: {
  readonly dataDirectory: string;
  readonly deploymentId: DeploymentId;
  readonly offer: MoveCopyOffer;
  readonly name: TransferCopyName;
  readonly trees: TreeCopySenderOptions["trees"];
  /** The database goes with this copy, to a target that takes it so. */
  readonly database?: Omit<DatabaseAheadOptions, "archive" | "folder">;
  readonly partBytes?: number;
  readonly restMs?: (lookMs: number) => number;
}): Promise<CopySource> {
  const { dataDirectory, database, deploymentId, offer, name, trees, ...options } = input;
  const folder = join(transferFolder(dataDirectory, offer.transferId), "database");
  const { archiveId, dataKey } = offer;
  const ahead =
    database &&
    new DatabaseAhead({ ...database, folder, archive: { archiveId, dataKey, deploymentId } });
  // Files may go ahead for days before anybody starts the move; the database begins with it.
  let started = !offer.ahead;
  const copy = await ServedCopy.open({
    ...options,
    trees: ahead
      ? [
          ...trees,
          { root: copiedDatabaseRoot, directory: DatabaseAhead.tree(folder), optional: true },
        ]
      : trees,
    beforeLook: async (seal) => {
      if (started) await ahead?.look(seal);
    },
    archiveId: offer.archiveId,
    deploymentId,
    name,
    dataKey: Buffer.from(transferCopySecrets(offer, name).dataKey, "base64"),
    stateDirectory: join(transferFolder(dataDirectory, offer.transferId), `copy-${name}`),
    answerWithinMs,
  });
  return {
    get progress() {
      const { progress } = copy;
      // Rested before the database is on its way too, the archive would have to carry all of it.
      return ahead && started && !ahead.begun ? { ...progress, caughtUp: false } : progress;
    },
    ...(ahead ? { databaseLooks: (seal: string) => ahead.sent(seal) } : {}),
    close: async () => void (await Promise.all([ahead?.close(), copy.close()])),
    async next(position, state) {
      started ||= !state.ahead;
      const next = await copy.next(position, state).catch(async (error: unknown) => {
        // The disk filled up meanwhile. Without the database the files may still have room.
        if (writeFailureLasts(error) === "disk-full") await ahead?.giveUp(error);
        throw error;
      });
      if (next === "making" || next.kind !== "part") return next;
      return {
        ...next,
        async read(start) {
          const handle = await open(next.file, fsConstants.O_RDONLY | noFollowFlag());
          return handle.createReadStream({ start, autoClose: true });
        },
      };
    },
  };
}

export interface MoveCopiesOptions {
  readonly open: (offer: MoveCopyOffer, name: TransferCopyName) => Promise<CopySource>;
  /** Whether every computer that a move to `target` needs takes part in its copies. */
  readonly reach: (target: TransferTarget, signal: AbortSignal) => Promise<boolean>;
  /** Agent home's full name on the computer that has it. */
  readonly agentHome: () => Promise<string>;
  /** This Home's own migrations, oldest first. */
  readonly migrations: readonly string[];
  /** Whether this computer is on a network to be spared: files that only go ahead wait for another. */
  readonly spareNetwork?: () => Promise<boolean>;
}

/** Two paths in one of a move's copies whose names are one name on the target's disk. */
export interface SameName {
  readonly copy: TransferCopyName;
  /** Null where the target's word for them is nothing to show anybody. */
  readonly paths: readonly [string, string] | null;
}

const moveIsOver = () => new Error("This move is over");

/** What one move's copies are served from. Whoever still asks for an earlier move has only that one's. */
class ServedMove {
  readonly transferId: string;
  readonly sources = new Map<TransferCopyName, Promise<CopySource>>();
  readonly open = new Map<TransferCopyName, CopySource>();
  readonly asked = new Set<TransferCopyName>();
  /** Since `begin`: who asked, and how often each copy had been looked over by then. */
  readonly askedAgain = new Set<TransferCopyName>();
  readonly looksBefore = new Map<TransferCopyName, number>();
  /** By copy, what its target has taken of the part under way, which comes after `held` bytes. */
  readonly going = new Map<
    TransferCopyName,
    { readonly digest: string; readonly held: number; taken: number }
  >();

  constructor(transferId: string) {
    this.transferId = transferId;
  }
}

/**
 * The copies of a move on the computer it moves from: what each target computer already has, and
 * the parts still to send. One move at a time, as there is.
 */
export class MoveCopies {
  readonly #options: MoveCopiesOptions;
  #move: ServedMove | undefined;
  /** Moves that are over. None comes back, though someone may still ask who read it before. */
  readonly #over = new Set<string>();
  /** What was served before is no longer read, or written to. */
  #closing: Promise<void> = Promise.resolve();
  /** How often each copy's target has asked for a part of any move: it is heard by its own. */
  readonly #asks: Record<TransferCopyName, number> = { host: 0, "agent-home": 0 };
  /** The move whose target said that it cannot read this Home's database. */
  #tooOldFor: string | undefined;
  /** The move whose target said that it goes on with the Runs that are cut off here. */
  #continuesRunsFor: string | undefined;
  /** The move whose target said that it takes the database with the copy `host`. */
  #takesDatabaseFor: string | undefined;
  /** The move whose target can't have two of a copy's names. */
  #sameName: ({ readonly transferId: string } & SameName) | undefined;

  constructor(options: MoveCopiesOptions) {
    this.#options = options;
  }

  reach(target: TransferTarget, signal: AbortSignal): Promise<boolean> {
    return this.#options.reach(target, signal);
  }

  agentHome(): Promise<string> {
    return this.#options.agentHome();
  }

  /**
   * Hears the newest migration the target of a move knows (`copyMigrationHeader`), and answers whether
   * its Opensteer is too old: one this Home knows too, and has left behind. One this Home does not
   * know is a newer Opensteer's, which brings this database forward.
   */
  heard(transferId: string, latestMigration: string): boolean {
    const at = this.#options.migrations.indexOf(latestMigration);
    if (at === -1 || at === this.#options.migrations.length - 1) return false;
    this.#tooOldFor = transferId;
    return true;
  }

  /** Whether the target of this move said that its Opensteer is too old for this Home's database. */
  tooOld(transferId: string): boolean {
    return this.#tooOldFor === transferId;
  }

  /** Hears which two names of a copy are one on the target's disk (`copySameNameHeader`). */
  heardSameName(transferId: string, copy: TransferCopyName, paths: SameName["paths"]): void {
    this.#sameName = { transferId, copy, paths };
  }

  /** Two names the target of this move can't both have, once it said so. */
  sameName(transferId: string): SameName | null {
    return this.#sameName?.transferId === transferId ? this.#sameName : null;
  }

  /** Hears that the target of a move goes on with the Runs cut off here (`copyContinuesRunsHeader`). */
  heardItContinuesRuns(transferId: string): void {
    this.#continuesRunsFor = transferId;
  }

  /** Whether the target of this move said so since this start. */
  continuesRuns(transferId: string): boolean {
    return this.#continuesRunsFor === transferId;
  }

  /** Hears that the target of a move takes the database with the copy `host` (`copyDatabaseHeader`). */
  heardItTakesDatabase(transferId: string): void {
    this.#takesDatabaseFor = transferId;
  }

  /** Whether the target of this move said so since this start. */
  takesDatabase(transferId: string): boolean {
    return this.#takesDatabaseFor === transferId;
  }

  /**
   * Every look at the database up to the last under this seal, where it went with the copy `host`;
   * null where the archive has to carry it.
   */
  async databaseLooks(transferId: string, seal: string): Promise<DatabaseLooksSent | null> {
    if (this.#move?.transferId !== transferId) return null;
    return (await this.#move.open.get("host")?.databaseLooks?.(seal)) ?? null;
  }

  /** Whether every copy's target has asked for a part of this move since this start. */
  get asked(): boolean {
    return transferCopyNames.every((name) => this.#move?.asked.has(name));
  }

  /**
   * Grows with every part of this copy that its target asks for, also once it has everything, and
   * while the bytes of one go out: a large file is one part, and may travel for hours.
   */
  asks(name: TransferCopyName): number {
    return this.#asks[name];
  }

  /** Copying begins, or goes on after a pause that was lifted: `caughtUp` starts over. */
  begin(): void {
    const move = this.#move;
    if (!move) return;
    move.askedAgain.clear();
    for (const name of transferCopyNames)
      move.looksBefore.set(name, move.open.get(name)?.progress.looks ?? 0);
  }

  /**
   * Whether every target has all but a little: the moment to seal. Only a target that has asked
   * since `begin`, and a look over everything that ended since, say so: one whose line dropped would
   * keep everybody waiting for nothing.
   */
  get caughtUp(): boolean {
    const move = this.#move;
    return transferCopyNames.every((name) => {
      const progress = move?.open.get(name)?.progress;
      return (
        progress?.caughtUp === true &&
        move!.askedAgain.has(name) &&
        progress.looks !== move!.looksBefore.get(name)
      );
    });
  }

  /** Whether every target has said that everything as of this seal is in place. */
  completed(seal: string): boolean {
    return transferCopyNames.every(
      (name) => this.#move?.open.get(name)?.progress.completed === seal,
    );
  }

  /** How much of the files the targets have; null until every copy has counted its own. */
  get fraction(): number | null {
    let [sent, total] = [0, 0];
    for (const name of transferCopyNames) {
      const progress = this.#move?.open.get(name)?.progress;
      if (!progress || progress.totalBytes === null) return null;
      sent += progress.sentBytes;
      total += progress.totalBytes;
    }
    return total > 0 ? Math.min(sent / total, 1) : 1;
  }

  /**
   * The bytes of the files the targets confirmed to hold or are taking now, of how many; null until
   * every copy has counted its own, or where a source can't say. A part may be one file of an hour.
   */
  get confirmed(): { readonly held: number; readonly total: number } | null {
    let [held, total] = [0, 0];
    for (const name of transferCopyNames) {
      const progress = this.#move?.open.get(name)?.progress;
      if (progress?.heldBytes === undefined || progress.totalBytes === null) return null;
      const going = this.#move?.going.get(name);
      const taken = going?.held === progress.heldBytes ? going.taken : 0;
      // A part that only takes files away makes less of what is there.
      const part = Math.max(0, progress.sentBytes - progress.heldBytes);
      held += progress.heldBytes + Math.min(taken, part);
      total += progress.totalBytes;
    }
    return { held, total };
  }

  /** What follows `position` in a copy, or "making" while that takes longer than an answer may. */
  async next(
    offer: MoveCopyOffer,
    name: TransferCopyName,
    position: CopyPosition,
  ): Promise<CopyAnswerPart> {
    if (this.#over.has(offer.transferId)) throw moveIsOver();
    let move = this.#move;
    if (move?.transferId !== offer.transferId) {
      void this.close();
      move = this.#move = new ServedMove(offer.transferId);
    }
    this.#asks[name] += 1;
    move.asked.add(name);
    move.askedAgain.add(name);
    // Whoever asks waits a little after this answer, as it never does after "making".
    if (offer.ahead && (await this.#options.spareNetwork?.())) return { kind: "unchanged" };
    const source = await this.#source(move, offer, name);
    const next = await source.next(position, offer);
    if (next === "making") return next;
    // The part before it is whole there, also one that left as many bytes as there were.
    if (next.kind !== "part" || move.going.get(name)?.digest !== next.digest)
      move.going.delete(name);
    if (next.kind !== "part") return next;
    return {
      ...next,
      read: async (start, signal) => {
        const bytes = await next.read(start, signal);
        const { digest } = next;
        const going = { digest, held: source.progress.heldBytes ?? 0, taken: start };
        move.going.set(name, going);
        return this.#counting(name, going, bytes);
      },
    };
  }

  /** The same bytes, each piece of which says that their target still takes them. */
  #counting(name: TransferCopyName, going: { taken: number }, bytes: Readable): Readable {
    const taken = new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        this.#asks[name] += 1;
        going.taken += chunk.byteLength;
        done(null, chunk);
      },
    });
    // Either end closes the other; whoever reads `taken` hears of a failure there.
    return pipeline(bytes, taken, () => undefined);
  }

  /**
   * Ends what is being read, also for whoever asked first; the copies stay on disk for the next
   * start. With `over`, that move has ended: nothing of it is served again.
   */
  close(over?: string): Promise<void> {
    if (over !== undefined) this.#over.add(over);
    const sources = [...(this.#move?.sources.values() ?? [])];
    this.#move = undefined;
    this.#closing = this.#closing.then(async () => {
      for (const source of sources)
        await source.then((opened) => opened.close()).catch(() => undefined);
    });
    return this.#closing;
  }

  async #source(
    move: ServedMove,
    offer: MoveCopyOffer,
    name: TransferCopyName,
  ): Promise<CopySource> {
    if (this.#move !== move) throw moveIsOver();
    const known = move.sources.get(name);
    if (known) return known;
    const opening = this.#closing.then(() => {
      if (this.#move !== move) throw moveIsOver();
      return this.#options.open(offer, name);
    });
    move.sources.set(name, opening);
    try {
      const source = await opening;
      move.open.set(name, source);
      return source;
    } catch (error) {
      move.sources.delete(name);
      throw error;
    }
  }
}

const PositionSchema = z.strictObject({
  part: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  chain: z.string().regex(/^[0-9a-f]{64}$/u),
});

/**
 * The parts of a move's copies, for the computers it moves to (`transferCopyDownloadPath`). As with
 * the move's archive, a download token is the only credential, compared in constant time; each copy
 * has its own (`transferCopySecrets`), and whatever is not offered to its holder answers the same 404.
 */
export function registerMoveCopies(
  app: FastifyInstance,
  copies: Pick<
    MoveCopies,
    "heard" | "heardItContinuesRuns" | "heardItTakesDatabase" | "heardSameName" | "next"
  >,
  offered: (transferId: string) => Promise<MoveCopyOffer | null>,
): void {
  app.get<{ Params: { transferId: string; copy: string } }>(
    "/maintenance/v1/transfers/:transferId/copies/:copy",
    apiRead(),
    async (request, reply) => {
      void reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
      const given = /^Bearer ([A-Za-z0-9_-]{1,128})$/u.exec(
        request.headers.authorization ?? "",
      )?.[1];
      const offer = await offered(request.params.transferId).catch(() => null);
      const name = TransferCopyNameSchema.safeParse(request.params.copy);
      const position = PositionSchema.safeParse(request.query);
      if (
        !offer ||
        given === undefined ||
        !name.success ||
        !sameToken(given, transferCopySecrets(offer, name.data).downloadToken) ||
        !position.success
      )
        return reply.code(404).send(notFound);
      // Its own files are fetched by the Home itself; Agent home may be by a newer Runner.
      if (name.data === "host" && request.headers[copyContinuesRunsHeader] === "1")
        copies.heardItContinuesRuns(offer.transferId);
      if (name.data === "host" && request.headers[copyDatabaseHeader] === "1")
        copies.heardItTakesDatabase(offer.transferId);
      const sameName = request.headers[copySameNameHeader];
      if (typeof sameName === "string")
        copies.heardSameName(offer.transferId, name.data, sameNamesIn(sameName));
      const knows = request.headers[copyMigrationHeader];
      if (
        sameName !== undefined ||
        (typeof knows === "string" && copies.heard(offer.transferId, knows))
      )
        // Nothing travels to it: the move ends in a moment, and this offer with it.
        return reply
          .header(copyAnswerHeader, "unchanged" satisfies CopyAnswer)
          .code(204)
          .send();
      const failed = (error: unknown) => {
        if (error instanceof CopyLostError)
          return reply
            .header(copyAnswerHeader, "start-over" satisfies CopyAnswer)
            .code(409)
            .send();
        request.log.warn({ err: error }, "Copying for the move hit a problem");
        return reply.code(503).send();
      };
      let next: CopyAnswerPart;
      try {
        next = await copies.next(offer, name.data, position.data);
      } catch (error) {
        return failed(error);
      }
      const answer: CopyAnswer =
        next === "making"
          ? next
          : next.kind !== "part"
            ? next.kind
            : next.final
              ? "last-part"
              : "part";
      if (next === "making" || next.kind !== "part")
        return reply.header(copyAnswerHeader, answer).code(204).send();
      const etag = `"${next.digest}"`;
      const range = /^bytes=(\d{1,15})-$/u.exec(request.headers.range ?? "");
      const start = range && request.headers["if-range"] === etag ? Number(range[1]) : 0;
      if (start >= next.sizeBytes)
        return reply.code(416).header("content-range", `bytes */${next.sizeBytes}`).send();
      const gone = new AbortController();
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished) gone.abort(new Error("Whoever asked for this part left"));
      });
      let bytes: Readable;
      try {
        bytes = await next.read(start, gone.signal);
      } catch (error) {
        return failed(error);
      }
      gone.signal.addEventListener("abort", () => bytes.destroy());
      if (gone.signal.aborted) bytes.destroy();
      void reply
        .header(copyAnswerHeader, answer)
        .header("etag", etag)
        .header("content-length", String(next.sizeBytes - start))
        .type("application/octet-stream");
      if (start > 0)
        void reply
          .code(206)
          .header("content-range", `bytes ${start}-${next.sizeBytes - 1}/${next.sizeBytes}`);
      return reply.send(bytes);
    },
  );
}
