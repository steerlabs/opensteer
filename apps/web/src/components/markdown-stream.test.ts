import { splitMarkdownBlocks } from "@opensteer/shared/markdown";
import { parseMarkdown } from "@opensteer/shared/markdownParser";
import { expect, it } from "vitest";

it.each([
  "Intro\n\n```html\n<div>\n\n[^note]: text\n\n</div>\n```\n\nEnd **bold**",
  "Intro\r\n\r\n1. first\r\n\r\n2.\r\n\r\nEnd",
  "Intro\r\n\r\n<T>\r\n\r\nEnd",
  "First\n\n~~~\n$$\n:::\n[ref]: /file\n~~~\n\n[ref]",
  "First\n\n<!-- comment\n\nbody -->\n\nLast",
  "First [ref]\n\n[ref]: https://example.com",
])("preserves the Markdown tree at every streamed prefix of %s", (sample) => {
  // Source offsets are local to each block.
  const tree = (nodes: unknown) =>
    JSON.stringify(nodes, (key, value) => (key === "position" ? undefined : value));
  for (let end = 1; end <= sample.length; end++) {
    const text = sample.slice(0, end);
    const blocks = splitMarkdownBlocks(text);
    const pieces = blocks.flatMap(
      (block, index) => parseMarkdown(block, { streaming: index === blocks.length - 1 }).children,
    );
    expect(tree(pieces), text).toBe(tree(parseMarkdown(text, { streaming: true }).children));
  }
  if (!sample.includes("<!--") && !sample.includes("https:"))
    expect(splitMarkdownBlocks(sample).length).toBeGreaterThan(1);
});
