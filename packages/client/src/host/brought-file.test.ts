import { FilePutInputSchema } from "@opensteer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { broughtFileId } from "./brought-file.js";

afterEach(() => vi.unstubAllGlobals());

it("names an upload by its file and place, also on a page over plain HTTP", async () => {
  // Such a page has neither `crypto.subtle` nor `crypto.randomUUID`, and the phone has no more.
  vi.stubGlobal("crypto", { getRandomValues: () => expect.unreachable() });
  const file = (name: string) => new File(["pixels"], name, { lastModified: 1 });
  const id = await broughtFileId("task-1", file("film.mov"));
  expect(FilePutInputSchema.shape.uploadId.safeParse(id).success).toBe(true);
  // Added again it goes on; another file, or the same one for another task, does not.
  expect(await broughtFileId("task-1", file("film.mov"))).toBe(id);
  expect(await broughtFileId("task-1", file("other.mov"))).not.toBe(id);
  expect(await broughtFileId("task-2", file("film.mov"))).not.toBe(id);
});

it("never resumes one file with another's bytes when name, length and time match", async () => {
  const file = (middle: string) =>
    new File(["opening", middle, "closing"], "Grüße 🎥.mov", { lastModified: 1 });
  const first = await broughtFileId("task-1", file("take 1"));
  expect(await broughtFileId("task-1", file("take 2"))).not.toBe(first);
  expect(await broughtFileId("task-1", file("take 1"))).toBe(first);
});
