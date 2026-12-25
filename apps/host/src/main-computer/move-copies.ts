import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  TransferCopyNameSchema,
  transferCopyNames,
  type TransferCopyName,
} from "@opensteer/control-plane-protocol/main-computer";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import type { DeploymentId } from "@opensteer/core";
import {
  CopyLostError,
  TreeCopySender,
  copyAnswerHeader,
  treesBytes,
  type CopyAnswer,
  type CopyPosition,
  type NextPart,
  type TreeCopySenderOptions,
} from "@opensteer/deployment-archive";
import { apiRead } from "@opensteer/shared/browserCookies";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { notFound, sameToken, transferFolder } from "./transfer-archive.js";

/** What a move's copies are sealed and served with, from the move's record. */
export interface MoveCopyOffer {
  readonly transferId: string;
  readonly archiveId: string;
  /** Base64, as the move keeps it. */
  readonly dataKey: string;
  readonly downloadToken: string;
  /** The seal under which nothing changes here any more; null while everybody works. */
  readonly seal: string | null;
}

/** An answer has to begin before anything on the way gives up on it. */
const answerWithinMs = 25_000;

export interface MoveCopiesOptions {
  readonly dataDirectory: string;
  readonly deploymentId: DeploymentId;
  readonly trees: (name: TransferCopyName) => Promise<TreeCopySenderOptions["trees"]>;
  readonly partBytes?: number;
  readonly restMs?: (lookMs: number) => number;
}

/**
 * The copies of a move on the computer it moves from: what each target computer already has, and
 * the parts still to send. One move at a time, as there is.
 */
export class MoveCopies {
  readonly #options: MoveCopiesOptions;
  #transferId: string | undefined;
  readonly #senders = new Map<TransferCopyName, Promise<TreeCopySender>>();
  readonly #open = new Map<TransferCopyName, TreeCopySender>();
  readonly #answers = new Map<string, Promise<NextPart>>();
  readonly #asked = new Set<TransferCopyName>();

  constructor(options: MoveCopiesOptions) {
    this.#options = options;
  }

  /** Whether every copy's target has asked for a part of this move since this start. */
  get asked(): boolean {
    return transferCopyNames.every((name) => this.#asked.has(name));
  }

  /** Whether every target has all but a little: the moment to seal. */
  get caughtUp(): boolean {
    return transferCopyNames.every((name) => this.#open.get(name)?.caughtUp === true);
  }

  /** Whether every target has said that everything as of this seal is in place. */
  completed(seal: string): boolean {
    return transferCopyNames.every((name) => this.#open.get(name)?.completed === seal);
  }

  /** The bytes of the files the targets have. */
  get sentBytes(): number {
    let bytes = 0;
    for (const sender of this.#open.values()) bytes += sender.sentBytes;
    return bytes;
  }

  /** Agent home's full name on this computer. */
  async agentHome(): Promise<string> {
    const trees = await this.#options.trees("agent-home");
    return trees[0]!.directory;
  }

  /** The bytes of all the files the copies bring. */
  async totalBytes(): Promise<number> {
    let bytes = 0;
    for (const name of transferCopyNames)
      bytes += await treesBytes(await this.#options.trees(name));
    return bytes;
  }

  /** What follows `position` in a copy, or "making" while that takes longer than an answer may. */
  async next(
    offer: MoveCopyOffer,
    name: TransferCopyName,
    position: CopyPosition,
  ): Promise<NextPart | "making"> {
    if (this.#transferId !== offer.transferId) {
      await this.close();
      this.#transferId = offer.transferId;
    }
    this.#asked.add(name);
    const asked = `${name} ${position.part} ${position.chain} ${offer.seal}`;
    let answer = this.#answers.get(asked);
    if (!answer) {
      answer = this.#sender(offer, name).then((sender) => sender.next(position, offer));
      this.#answers.set(asked, answer);
      const forget = () => this.#answers.delete(asked);
      answer.then(forget, forget);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"making">((resolve) => {
      timer = setTimeout(() => resolve("making"), answerWithinMs);
    });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  }

  /** Ends what is being read; the copies stay on disk for the next start. */
  async close(): Promise<void> {
    const senders = [...this.#senders.values()];
    this.#transferId = undefined;
    this.#senders.clear();
    this.#open.clear();
    this.#asked.clear();
    for (const sender of senders) await (await sender.catch(() => undefined))?.close();
  }

  async #sender(offer: MoveCopyOffer, name: TransferCopyName): Promise<TreeCopySender> {
    const known = this.#senders.get(name);
    if (known) return known;
    const { dataDirectory, deploymentId, trees, partBytes, restMs } = this.#options;
    const opening = trees(name).then((from) =>
      TreeCopySender.open({
        archiveId: offer.archiveId,
        deploymentId,
        name,
        dataKey: Buffer.from(transferCopySecrets(offer, name).dataKey, "base64"),
        trees: from,
        stateDirectory: join(transferFolder(dataDirectory, offer.transferId), `copy-${name}`),
        ...(partBytes ? { partBytes } : {}),
        ...(restMs ? { restMs } : {}),
      }),
    );
    this.#senders.set(name, opening);
    try {
      const sender = await opening;
      if (this.#senders.get(name) === opening) this.#open.set(name, sender);
      return sender;
    } catch (error) {
      if (this.#senders.get(name) === opening) this.#senders.delete(name);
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
  copies: Pick<MoveCopies, "next">,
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
      let next: NextPart | "making";
      try {
        next = await copies.next(offer, name.data, position.data);
      } catch (error) {
        if (error instanceof CopyLostError) return reply.code(409).send();
        request.log.warn({ err: error }, "Copying for the move hit a problem");
        return reply.code(503).send();
      }
      const answer: CopyAnswer =
        next === "making"
          ? next
          : next.kind !== "part"
            ? next.kind
            : next.final
              ? "last-part"
              : "part";
      void reply.header(copyAnswerHeader, answer);
      if (next === "making" || next.kind !== "part") return reply.code(204).send();
      const handle = await open(next.file, fsConstants.O_RDONLY | noFollowFlag());
      const etag = `"${next.digest}"`;
      const range = /^bytes=(\d{1,15})-$/u.exec(request.headers.range ?? "");
      const start = range && request.headers["if-range"] === etag ? Number(range[1]) : 0;
      if (start >= next.sizeBytes) {
        await handle.close();
        return reply.code(416).header("content-range", `bytes */${next.sizeBytes}`).send();
      }
      void reply
        .header("etag", etag)
        .header("content-length", String(next.sizeBytes - start))
        .type("application/octet-stream");
      if (start > 0)
        void reply
          .code(206)
          .header("content-range", `bytes ${start}-${next.sizeBytes - 1}/${next.sizeBytes}`);
      return reply.send(handle.createReadStream({ start, autoClose: true }));
    },
  );
}
