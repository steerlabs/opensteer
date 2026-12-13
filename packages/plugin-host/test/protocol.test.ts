import { expect, test } from "vitest";
import { frame, frameBytes, framing, lastFrame, unframe } from "../src/protocol.ts";

/** A body that hands out `chunks` one read at a time and counts the bytes read from it. */
function upstream(chunks: Uint8Array[]) {
  const read = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks.shift();
        if (!chunk) return controller.close();
        read.bytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { body, read };
}

test("reads frames of up to frameBytes", async () => {
  const bytes = new Uint8Array(frameBytes).fill(7);
  const { body } = upstream([frame(bytes), frame(bytes.subarray(1)), lastFrame]);
  const read = new Uint8Array(await new Response(unframe(body, () => new Error())).arrayBuffer());
  expect(read).toEqual(new Uint8Array(2 * frameBytes - 1).fill(7));
});

test("refuses a frame longer than frameBytes as soon as its length arrives", async () => {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, 0xffffffff);
  const filler = Array.from({ length: 64 }, () => new Uint8Array(frameBytes));
  const { body, read } = upstream([length, ...filler]);
  const cut = new Error("cut");
  await expect(new Response(unframe(body, () => cut)).arrayBuffer()).rejects.toBe(cut);
  expect(read.bytes).toBe(4);
});

test("refuses bytes after the end frame, also in the read that ends the stream", async () => {
  const whole = [frame(new Uint8Array([1, 2])), lastFrame];
  for (const chunks of [
    [new Uint8Array(Buffer.concat([...whole, new Uint8Array([9])]))],
    [...whole, new Uint8Array([9])],
  ]) {
    const cut = new Error("cut");
    const { body } = upstream(chunks);
    await expect(new Response(unframe(body, () => cut)).arrayBuffer()).rejects.toBe(cut);
  }
});

test("frames a chunk longer than frameBytes in frames the Home accepts", async () => {
  const bytes = new Uint8Array(3 * frameBytes + 1).map((_, at) => at % 251);
  const { readable, writable } = framing();
  const writer = writable.getWriter();
  void writer.write(bytes).then(() => writer.close());
  const read = await new Response(unframe(readable, () => new Error("cut"))).arrayBuffer();
  expect(new Uint8Array(read)).toEqual(bytes);
});
