import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { DeploymentIdSchema, createId } from "@opensteer/core";
import { homeFilesMaxBytes } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { RunFileRelay } from "../agents/run-file-relay.js";
import { agentHomeCopy } from "./agent-home-copy.js";

const position = { part: 0, chain: "0".repeat(64) };
const digest = "d".repeat(64);
const progress = { caughtUp: false, completed: null, looks: 0, sentBytes: 0, totalBytes: null };

/** A copy whose computer has one part, `bytes`, and sends of it what it is asked for. */
function copyOf(bytes: Buffer, body = (piece: Buffer): Readable => Readable.from([piece])) {
  const relay = new RunFileRelay();
  const opened = vi.spyOn(relay, "open");
  const uploads: Promise<unknown>[] = [];
  const computer = createId("runner");
  const copy = agentHomeCopy({
    archiveId: "arc_0192f4a1-1111-4000-8000-000000000001",
    deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
    dataKey: Buffer.alloc(32, 7).toString("base64"),
    relay,
    computer: async () => computer,
    awake: async () => undefined,
    request: async (_computer, { send }, signal) => {
      if (send) {
        expect(send.digest).toBe(digest);
        expect(send.length).toBeLessThanOrEqual(homeFilesMaxBytes);
        const piece = bytes.subarray(send.start, send.start + send.length);
        const { id, token } = send.transfer;
        const stream = body(piece);
        const uploading = relay.upload(
          id,
          token,
          { name: "part", sizeBytes: piece.byteLength, stream },
          signal,
        );
        uploads.push(uploading.catch(() => "ended"));
        await uploading;
      }
      return {
        ok: true,
        data: {
          kind: "copy",
          next: { digest, final: false, sizeBytes: bytes.byteLength },
          progress,
        },
      } as never;
    },
  });
  return { copy, opened, uploads };
}
async function partOf(copy: ReturnType<typeof copyOf>["copy"]) {
  const next = await copy.next(position, { seal: null });
  if (next === "making" || next.kind !== "part") throw new Error("There is no part");
  return next;
}

it("passes a part larger than one transfer on whole, from any byte on", async () => {
  const bytes = randomBytes(2 * homeFilesMaxBytes + 1_000);
  const { copy, opened } = copyOf(bytes);
  const part = await partOf(copy);
  const { signal } = new AbortController();
  for (const [start, pieces] of [
    [0, 3],
    [homeFilesMaxBytes + 10, 2],
    [bytes.byteLength - 1, 1],
  ] as const) {
    opened.mockClear();
    const passed = await buffer(await part.read(start, signal));
    expect(passed.equals(bytes.subarray(start))).toBe(true);
    expect(opened).toHaveBeenCalledTimes(pieces);
  }
});

it("leaves nothing open when whoever asked leaves, or the move ends", async () => {
  // The computer has begun to send and goes on for as long as somebody listens.
  const { copy, uploads } = copyOf(Buffer.alloc(1_000), () => {
    const sending = new Readable({ read: () => undefined });
    sending.push("some");
    return sending;
  });
  const part = await partOf(copy);
  const leaving = new AbortController();
  const stream = await part.read(0, leaving.signal);
  stream.on("error", () => undefined).resume();
  leaving.abort();
  await expect(uploads[0]).resolves.toBe("ended");
  await vi.waitFor(() => expect(stream.destroyed).toBe(true));

  const other = await part.read(0, new AbortController().signal);
  other.on("error", () => undefined).resume();
  await copy.close();
  await expect(uploads[1]).resolves.toBe("ended");
  await vi.waitFor(() => expect(other.destroyed).toBe(true));
  await expect(part.read(0, new AbortController().signal)).rejects.toThrow();
});
