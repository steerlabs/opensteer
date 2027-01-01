import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { filePieceMaxBytes, type FilePieceReceipt, type FilePutAnswer } from "@opensteer/protocol";
import { classifyClientFailure } from "../connections/operation-error.js";
import type { FileSearchPlace, HostClient } from "./client.js";

/** How long a piece the line lost waits before each next try; then the connection decides. */
const waitsMs = [500, 1_500, 4_000];

type NotTaken = Exclude<FilePutAnswer["status"], "ok">;

/** The computer a task works on did not take a file. */
export class FileNotTaken extends Error {
  readonly status: NotTaken;
  constructor(status: NotTaken) {
    super(`The file was not taken: ${status}`);
    this.name = "FileNotTaken";
    this.status = status;
  }
}

/** Why it did not, in words for the person. */
export const fileNotTakenText: Record<NotTaken, string> = {
  asleep: "The computer this task works on is asleep. Try again once it is awake.",
  "disk-full": "There is no room for this file on the computer this task works on.",
  offline: "The computer this task works on is offline. Try again once it is back.",
  unavailable: "This task’s folder isn’t there.",
  "update-required":
    "Update Opensteer on the computer this task works on to send it a file this large.",
};

/**
 * Brings a file of any size to a task's folder and answers its path there. It goes in pieces, and
 * each starts by where the file ends on that computer: called again with the same `uploadId`, after
 * a break or a reload, it goes on.
 */
export async function bringFile(
  client: Pick<HostClient, "putFile">,
  input: {
    readonly file: Blob;
    readonly name: string;
    readonly onProgress: (share: number) => void;
    readonly place: FileSearchPlace;
    readonly signal: AbortSignal;
    readonly uploadId: string;
  },
): Promise<string> {
  const { file, name, onProgress, place, signal, uploadId } = input;
  const put = async (offset: number, end: number): Promise<FilePieceReceipt> => {
    const answer = await client.putFile(
      { name, offset, place, sizeBytes: file.size, uploadId },
      file.slice(offset, end),
      signal,
    );
    signal.throwIfAborted();
    if (answer.status !== "ok") throw new FileNotTaken(answer.status);
    onProgress(answer.received / file.size);
    return answer;
  };
  // Asked first, which also wakes a sleeping computer: the pieces go once it is up.
  let there: FilePieceReceipt | null = null;
  let lost = 0;
  while (there === null || there.path === null) {
    try {
      const from: number = there?.received ?? 0;
      const next = await put(from, there ? from + filePieceMaxBytes : 0);
      if (there && next.path === null && next.received <= there.received)
        throw new Error("The computer did not take the next piece.");
      there = next;
      lost = 0;
    } catch (error) {
      const wait = waitsMs[lost++];
      if (signal.aborted || wait === undefined || classifyClientFailure(error).kind !== "transport")
        throw error;
      // Sent again as it was: if only the answer was lost, the computer says where to go on.
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return there.path;
}

/**
 * The same file for the same draft is the same upload, also after a reload: what a person adds
 * again goes on where it stopped.
 */
export async function broughtFileId(
  scope: string,
  file: File,
  signal?: AbortSignal,
): Promise<string> {
  // Two files from different folders can have identical names, sizes and timestamps. Include
  // every byte before asking to resume, reading a little at a time even for a multi-GB video.
  const hash = sha256.create();
  hash.update(utf8ToBytes(JSON.stringify([scope, file.name, file.size, file.lastModified])));
  const chunk = 1_024 * 1_024;
  for (let offset = 0; offset < file.size; offset += chunk) {
    signal?.throwIfAborted();
    const bytes = await file.slice(offset, offset + chunk).arrayBuffer();
    hash.update(new Uint8Array(bytes));
  }
  signal?.throwIfAborted();
  const facts = bytesToHex(hash.digest());
  return facts.replace(/^(.{8})(.{4})(.{3})(.{3})(.{12}).*$/u, "$1-$2-8$3-8$4-$5");
}
