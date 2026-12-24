import { filePieceMaxBytes, type FilePieceReceipt, type FilePutAnswer } from "@opensteer/protocol";
import { classifyClientFailure } from "../connections/operation-error.js";
import type { FileSearchPlace, HostClient } from "./client.js";

/** How long a piece the line lost waits before each next try; then the connection decides. */
const waitsMs = [500, 1_500, 4_000];

/** Why the computer a task works on did not take a file, in words for the person. */
export class FileNotTaken extends Error {
  constructor(status: Exclude<FilePutAnswer["status"], "ok">) {
    super(reasons[status]);
    this.name = "FileNotTaken";
  }
}
const reasons: Record<Exclude<FilePutAnswer["status"], "ok">, string> = {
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
export async function broughtFileId(scope: string, file: File): Promise<string> {
  // A page over plain HTTP has no digest. There each adding starts anew.
  if (!globalThis.crypto.subtle) return globalThis.crypto.randomUUID();
  const facts = JSON.stringify([scope, file.name, file.size, file.lastModified]);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(facts));
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5");
}
