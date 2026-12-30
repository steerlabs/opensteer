import { expect, it } from "vitest";
import { TranscriptFileOpenSchema } from "./transcript-files.js";

it("accepts pages with or without a list and bounds the addresses sent together", () => {
  const page = (pageLinks?: unknown) =>
    TranscriptFileOpenSchema.safeParse({
      status: "ok",
      name: "sources.html",
      mediaType: "text/html",
      sizeBytes: 4,
      resource: { kind: "home", key: "opaque", revision: "revision" },
      preview: { kind: "text", text: "Page", truncated: false, pageLinks },
    }).success;
  expect(page()).toBe(true);
  expect(page({ addresses: [], more: 0 })).toBe(true);
  const web = "https://example.org/";
  const longest = web.padEnd(4096, "a");
  expect(page({ addresses: [longest], more: 10, tooLong: true })).toBe(true);
  for (const addresses of [
    [longest + "a"],
    Array(51).fill(web),
    Array(5).fill(longest),
    ["file:///somewhere"],
    ["https://example.org/\u202e"],
  ])
    expect(page({ addresses, more: 0 })).toBe(false);
  expect(page({ addresses: [], more: -1 })).toBe(false);
});
