import { FilePutInputSchema } from "@opensteer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { broughtFileId } from "./brought-file.js";

afterEach(() => vi.unstubAllGlobals());

it("names an upload by its file and place, also on a page over plain HTTP", () => {
  // Such a page has neither `crypto.subtle` nor `crypto.randomUUID`, and the phone has no more.
  vi.stubGlobal("crypto", { getRandomValues: () => expect.unreachable() });
  const file = (name: string) => new File(["pixels"], name, { lastModified: 1 });
  const id = broughtFileId("task-1", file("film.mov"));
  expect(FilePutInputSchema.shape.uploadId.safeParse(id).success).toBe(true);
  // Added again it goes on; another file, or the same one for another task, does not.
  expect(broughtFileId("task-1", file("film.mov"))).toBe(id);
  expect(broughtFileId("task-1", file("other.mov"))).not.toBe(id);
  expect(broughtFileId("task-2", file("film.mov"))).not.toBe(id);
});
