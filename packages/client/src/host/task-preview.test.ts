import { createId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { taskForPreview, taskPreviewLink, previewLinks, openTaskPreview } from "./task-preview.js";

const thread = createId("thread");
it("identifies only an explicit dev address inside a task and keeps its path, query and fragment", () => {
  expect(taskPreviewLink(thread, "http://localhost:5173/src?q=one#two")).toEqual({
    threadId: thread,
    port: 5173,
    path: "/src?q=one",
    hash: "#two",
  });
  for (const host of ["localhost", "127.0.0.1", "[::1]"])
    expect(taskPreviewLink(thread, host + ":3000")?.port).toBe(3000);
  for (const bad of [
    "https://localhost:5173",
    "http://localhost:5173@other.test",
    "http://user@localhost:5173",
    "127.1:3000",
    "http://localhost:65536",
    "localhost:80",
    "localhost:3000//example.test",
    "http://localhost:3000\\@evil.test",
    "localhost:3000.evil",
    "https://example.test",
    "//localhost:5173",
    "localhost:5173/../x",
    "localhost:5173/?opensteer-ticket=x",
  ])
    expect(taskPreviewLink(thread, bad), bad).toBeNull();
  expect(taskPreviewLink(null, "localhost:5173")).toBeNull();
});
it("finds local links in console output without matching another hostname or changing the text", () => {
  const raw =
    "Local: http://localhost:5173/\n notlocalhost:3000 my.localhost:3030 foo://localhost:8080 example.com/localhost:5173 127.0.0.1:3000/a";
  expect(previewLinks(raw)).toEqual(["http://localhost:5173/", "127.0.0.1:3000/a"]);
});
it("closes even a late answer and never displays a fallback URL on the Home origin", async () => {
  const id = "app_11111111-1111-4111-8111-111111111111";
  const rpc = vi
    .fn()
    .mockResolvedValue({ ok: true, data: { id, entryUrl: "https://home.test/v1" } });
  const input = taskPreviewLink(thread, "localhost:5173")!;
  await expect(openTaskPreview({ "task.preview": rpc }, input)).rejects.toThrow();
  expect(rpc).toHaveBeenLastCalledWith({ close: id });
});

it("keeps typed localhost in the originating task and leaves ordinary tabs alone", () => {
  const other = createId("thread");
  expect(taskForPreview("person", thread)).toBe(thread);
  expect(taskForPreview({ taskId: other }, thread)).toBe(other);
  expect(taskForPreview("person")).toBeNull();
  expect(taskForPreview({ connectionId: createId("agentConnection") })).toBeNull();
});

it("recognizes Vite's colored localhost address exactly once", () => {
  const color = String.fromCharCode(27) + "[";
  const output = `  ➜  Local:   ${color}36mhttp://localhost:${color}1m5173${color}22m/${color}39m\nhttp://localhost:5173/`;
  expect(previewLinks(output.split("\n")[0]!)).toEqual(["http://localhost:5173/"]);
  expect(previewLinks(output)).toEqual(["http://localhost:5173/"]);
});
