import { AttachmentNameSchema } from "@opensteer/core";
import { htmlRenderFileName } from "./layout.js";
import { expect, it, vi } from "vitest";
import { prepareVisual } from "./document.js";
import { visualEvent } from "@opensteer/shared/transcriptMedia";

it("embeds only authorized images relative to the document, keeping the same page on every device", async () => {
  const read = vi.fn(async (name: string) =>
    name.endsWith(".html")
      ? { mediaType: "text/html", bytes: Buffer.from('<img src="assets/my%20image.png">') }
      : { mediaType: "image/png", bytes: Buffer.from("image") },
  );
  const html = await prepareVisual({ path: "report/index.html" }, read);
  expect(read.mock.calls.map(([name]) => name)).toEqual([
    "report/index.html",
    "report/assets/my image.png",
  ]);
  expect(html).toContain("data:image/png;base64,aW1hZ2U=");
  expect(html).toContain("<head><!--opensteer-visual-runtime--></head>");
  expect(html).not.toMatch(/<style|<script/u);
});
it.each([
  "<style>body{height:100vh}</style>",
  '<p style="height:90dvh">',
  '<img src="https://example.com/x">',
  '<script src="http://localhost:80"></script>',
  '<meta http-equiv="refresh" content="0">',
])("rejects dependencies and layouts that cannot be displayed safely %s", async (html) => {
  await expect(prepareVisual({ html }, vi.fn())).rejects.toThrow();
});
it("accepts bounded frame heights, ordinary web links and Escape only", () => {
  expect(visualEvent({ type: "visual-height", height: 1e9 })).toEqual({
    type: "height",
    height: 20_000,
  });
  expect(visualEvent({ type: "visual-height", height: 3 })).toEqual({ type: "height", height: 80 });
  expect(visualEvent({ type: "visual-escape", key: "a" })).toEqual({ type: "escape" });
  expect(visualEvent({ type: "visual-link", url: "javascript:1" })).toBeNull();
  expect(visualEvent({ type: "visual-link", url: "opensteer:task" })).toBeNull();
});

it("publishes a valid filename without cutting UTF-8 characters in long titles", () => {
  for (const title of ["報告".repeat(100), "🌱".repeat(100), "///"]) {
    const name = htmlRenderFileName(title);
    expect(AttachmentNameSchema.parse(name)).toBe(name);
    expect(name.endsWith(".html")).toBe(true);
    expect(name).not.toContain("�");
  }
});
