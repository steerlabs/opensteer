import { createWriteStream } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { SameNameError, nameKey, type CopyPosition, type TreeCopyReceiver } from "./copying.js";
import { DiskTooFullError } from "./room.js";

/** What the source says, in `copyAnswerHeader`: that it sends a part, or why there is none. */
export type CopyAnswer = "part" | "last-part" | "making" | "unchanged" | "complete" | "start-over";
export const copyAnswerHeader = "x-opensteer-copy";
/**
 * What the target says with each request: the newest migration it knows. A source whose database has
 * later ones ends the move there and then, before the files travel and anybody waits. A source or
 * a target without it says nothing, and the archive is refused at the end instead.
 */
export const copyMigrationHeader = "x-opensteer-latest-migration";
/**
 * Said with each request by a target that goes on with the Runs a source cut off to switch. For one
 * that says nothing they end at the source, as a Stop ends them: it could not go on with them.
 */
export const copyContinuesRunsHeader = "x-opensteer-continues-runs";
/**
 * Said with each request by a target that reads in the database from the copy `host`
 * (`copiedDatabaseRoot`). For one that says nothing the archive carries it.
 */
export const copyDatabaseHeader = "x-opensteer-takes-database";

/**
 * Said by a target whose disk takes two names of the copy for one: which two. The source ends the
 * move, and its person renames one. To an earlier source it means nothing: there the copy stands
 * still until somebody stops the move, and nothing is lost.
 */
export const copySameNameHeader = "x-opensteer-same-name";
export const sameNameHeader = ({ paths }: Pick<SameNameError, "paths">): string =>
  paths.map((path) => Buffer.from(path).toString("base64url")).join(".");
/**
 * The two paths in `sameNameHeader`, for a person to read. It is the other computer's word: null
 * unless they are two names in one folder that some disk may take for one, and show as they are.
 */
export function sameNamesIn(header: string): [string, string] | null {
  const said = /^([\w-]{1,6000})\.([\w-]{1,6000})$/u.exec(header);
  if (!said) return null;
  const [one, other] = [said[1]!, said[2]!].map((path) =>
    Buffer.from(path, "base64url").toString(),
  ) as [string, string];
  const plain = [one, other].every(
    (path) =>
      !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(path) &&
      path.split("/").every((name) => !["", ".", ".."].includes(name)),
  );
  return plain &&
    one !== other &&
    dirname(one) === dirname(other) &&
    nameKey(one) === nameKey(other)
    ? [one, other]
    : null;
}

/** The query that asks for the part after `position`. */
export const copyQuery = (position: CopyPosition) =>
  `part=${position.part}&chain=${position.chain}`;

/**
 * Whoever answers at the source's address knows nothing of this copy: its move ended, or it went
 * through and another Opensteer answers there. It says nothing about what has arrived.
 */
export class CopyEndedError extends Error {
  constructor() {
    super("The computer this copy comes from no longer offers it");
    this.name = "CopyEndedError";
  }
}

/** The disk has no room for the next part and what is in it. */
export class CopyNoRoomError extends Error {
  constructor() {
    super("This computer's disk is full");
    this.name = "CopyNoRoomError";
  }
}

/** Parts that may wait to be applied while the next one travels. */
const partsWaiting = 2;
/** A connection that brings nothing for this long is given up and taken up again. */
const silentMs = 60_000;

export interface ReceiveCopyOptions {
  /** Where the source serves this copy (`transferCopyPath`). */
  readonly url: string;
  readonly downloadToken: string;
  /** The newest migration this computer knows (`copyMigrationHeader`). */
  readonly latestMigration?: string;
  readonly receiver: TreeCopyReceiver;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  /** How long to wait after an answer without a part, and after the n-th failure in a row. */
  readonly pauseMs?: (failures: number) => number;
}

const defaultPause = (failures: number) =>
  failures === 0 ? 2_000 : Math.min(30_000, 1_000 * 2 ** Math.min(failures, 5));

/**
 * Brings a copy here until everything of the sealed source is in place. A line that breaks is taken
 * up again where it broke, also in the middle of a part, for as long as the source offers the copy.
 * Once everything is here it stays done, whoever answers at the source's address after the move.
 */
export async function receiveCopy(options: ReceiveCopyOptions): Promise<void> {
  const { receiver } = options;
  const pause = options.pauseMs ?? defaultPause;
  const signal = options.signal ?? new AbortController().signal;
  let applying: Promise<void> = Promise.resolve();
  let applyFailure: { readonly error: unknown } | undefined;
  const settle = async (waiting: number) => {
    while (receiver.waiting > waiting && !applyFailure) await applying;
    if (applyFailure) throw applyFailure.error;
  };
  const apply = () => {
    applying = applying.then(async () => {
      if (!applyFailure)
        await receiver.apply().catch((error: unknown) => {
          applyFailure = { error };
        });
    });
  };
  for (let waiting = receiver.waiting; waiting > 0; waiting -= 1) apply();
  try {
    for (let failures = 0; ;) {
      signal.throwIfAborted();
      await settle(partsWaiting);
      let answer: CopyAnswer | "failed";
      try {
        answer = await fetchPart(options, signal);
        failures = 0;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CopyEndedError) {
          await settle(0);
          if (receiver.complete) return;
          throw error;
        }
        if (error instanceof CopyNoRoomError || error instanceof DiskTooFullError) throw error;
        failures += 1;
        answer = "failed";
      }
      if (answer === "part" || answer === "last-part") {
        apply();
        // The source hears that it is done only once all of it is in place here.
        if (answer === "last-part") await settle(0);
      } else if (answer === "start-over") {
        await settle(0);
        await receiver.startOver();
      } else if (answer === "complete") {
        await settle(0);
        if (receiver.complete) return;
        throw new Error("The copy ended without its last part");
      } else if (answer !== "making") await delay(pause(failures), undefined, { signal });
    }
  } catch (error) {
    // Unheard, it is said again: whoever runs this again meets the same two names.
    if (error instanceof SameNameError) await tellSameName(options, error, signal).catch(() => {});
    throw error;
  } finally {
    await applying;
  }
}

async function tellSameName(
  { url, downloadToken, receiver, fetch: request = fetch }: ReceiveCopyOptions,
  names: SameNameError,
  signal: AbortSignal,
): Promise<void> {
  const response = await request(`${url}?${copyQuery(receiver.position)}`, {
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(silentMs)]),
    headers: {
      authorization: `Bearer ${downloadToken}`,
      [copySameNameHeader]: sameNameHeader(names),
    },
  });
  await response.body?.cancel();
}

/** Brings the next part here whole and as the source has it; anything else is no answer. */
async function fetchPart(
  { url, downloadToken, latestMigration, receiver, fetch: request = fetch }: ReceiveCopyOptions,
  signal: AbortSignal,
): Promise<CopyAnswer> {
  const begun = await receiver.begun();
  const silent = new AbortController();
  const timer = setTimeout(() => silent.abort(new Error("The source fell silent")), silentMs);
  try {
    const response = await request(`${url}?${copyQuery(receiver.position)}`, {
      redirect: "manual",
      signal: AbortSignal.any([signal, silent.signal]),
      headers: {
        authorization: `Bearer ${downloadToken}`,
        "accept-encoding": "identity",
        [copyContinuesRunsHeader]: "1",
        [copyDatabaseHeader]: "1",
        ...(latestMigration ? { [copyMigrationHeader]: latestMigration } : {}),
        // Only of the very file it began with: a part sealed again comes whole.
        ...(begun ? { range: `bytes=${begun.bytes}-`, "if-range": `"${begun.digest}"` } : {}),
      },
    });
    if (response.status === 404) throw new CopyEndedError();
    const answer = response.headers.get(copyAnswerHeader) as CopyAnswer | null;
    // Only in the source's own words: a bare 409 may come from anybody on the way, and from an
    // Opensteer that has moved away.
    if (response.status === (answer === "start-over" ? 409 : 204) && answer) return answer;
    // Somebody on the way, or the source in trouble, says nothing about what has arrived.
    if (![200, 206, 416].includes(response.status))
      throw new Error(`The source answered ${response.status}`);
    const digest = /^"([0-9a-f]{64})"$/u.exec(response.headers.get("etag") ?? "")?.[1];
    const length = Number(response.headers.get("content-length") ?? 0);
    const resumes = response.status === 206 && begun !== null && begun.digest === digest;
    const from = resumes ? begun.bytes : 0;
    const total = from + length;
    if (
      (response.status !== 200 && !resumes) ||
      (resumes &&
        response.headers.get("content-range") !== `bytes ${from}-${total - 1}/${total}`) ||
      (answer !== "part" && answer !== "last-part") ||
      digest === undefined ||
      !Number.isSafeInteger(length) ||
      length < 1 ||
      !response.body
    ) {
      await receiver.dropBegun();
      throw new Error(`The source gave no part it could be asked for (${response.status})`);
    }
    if (!resumes) await receiver.dropBegun();
    const file = receiver.arriving(digest);
    const room = await statfs(dirname(file));
    if (room.bavail * room.bsize < length * 3) throw new CopyNoRoomError();
    let received = from;
    await pipeline(
      Readable.fromWeb(response.body as never),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          timer.refresh();
          received += chunk.byteLength;
          if (received > total) throw new Error("The part is longer than the source said");
          yield chunk;
        }
      },
      createWriteStream(file, { flags: resumes ? "a" : "wx", mode: 0o600 }),
    );
    if (received !== total) throw new Error("The part was cut short");
    if (!(await receiver.hold(digest))) throw new Error("The part arrived altered");
    return answer;
  } finally {
    clearTimeout(timer);
    silent.abort();
  }
}
