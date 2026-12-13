import { describe, expect, it } from "vitest";
import { prepareMarkdown } from "./prepare-markdown.js";

const defaults = {
  allowInternalLinks: true,
  hasTranscriptImages: true,
  streaming: false,
} as const;

describe("prepareMarkdown", () => {
  it("keeps plain text untouched via fast path", () => {
    const result = prepareMarkdown("Hello world.\n\nSecond paragraph.", defaults);
    expect(result.markdown).toBe("Hello world.\n\nSecond paragraph.");
    expect(result.links).toEqual([]);
  });

  it("hides incomplete trailing links while streaming", () => {
    const result = prepareMarkdown("See [the report](opensteer:thr_123", {
      ...defaults,
      streaming: true,
    });
    expect(result.markdown).not.toContain("opensteer:thr_123");
  });

  it("rewrites remote images to plain words and never leaves remote image markdown", () => {
    const result = prepareMarkdown(
      "Look ![a chart](https://a.co/chart.png) and ![](https://b.co/x.png)",
      defaults,
    );
    expect(result.markdown).toBe("Look a chart and https://b.co/x.png");
    expect(result.markdown).not.toContain("![");
  });

  it("resolves reference links and turns referenced remote images into plain words", () => {
    const result = prepareMarkdown(
      "[docs][ref] ![a chart][img]\n\n[ref]: https://a.co/x\n[img]: https://a.co/c.png",
      defaults,
    );
    expect(result.markdown).toBe("[docs](https://a.co/x) a chart");
    expect(result.links).toEqual([{ label: "docs", url: "https://a.co/x" }]);
  });

  it("isolates local transcript images onto their own paragraph block", () => {
    const result = prepareMarkdown("Before ![shot](./shot.png) after", defaults);
    expect(result.markdown).toBe("Before \n\n![shot](./shot.png)\n\n after");
  });

  it("renders local images as plain text when transcript images are unavailable", () => {
    const result = prepareMarkdown("![shot](./shot.png)", {
      ...defaults,
      hasTranscriptImages: false,
    });
    expect(result.markdown).toBe("shot");
  });

  it.each([
    ["javascript:", "javascript:alert(1)"],
    ["credentialed URL", "https://reader:secret@example.test/private"],
  ])("strips %s links to plain text while keeping inner formatting", (_name, href) => {
    const result = prepareMarkdown(`See **[the words](${href})** now.`, defaults);
    expect(result.markdown).toBe("See **the words** now.");
    expect(result.links).toEqual([]);
  });

  it("strips internal links outside a Deployment and keeps them inside one", () => {
    const input =
      "Check [task](opensteer:thr_00000000-0000-4000-8000-000000000002) and [file](/Users/me/notes.md:42).";
    const allowed = prepareMarkdown(input, { ...defaults, allowInternalLinks: true });
    expect(allowed.markdown).toBe(input);
    expect(allowed.links).toEqual([
      { label: "task", url: "opensteer:thr_00000000-0000-4000-8000-000000000002" },
      { label: "file", url: "/Users/me/notes.md:42" },
    ]);

    const disallowed = prepareMarkdown(input, { ...defaults, allowInternalLinks: false });
    expect(disallowed.markdown).toBe("Check task and file.");
    expect(disallowed.links).toEqual([]);
  });

  it("never modifies links or images inside fenced code blocks or inline code", () => {
    const input = [
      "Inline `![img](https://a.co/x.png)` and `[bad](javascript:alert(1))`.",
      "",
      "```md",
      "![img](https://a.co/x.png)",
      "[bad](javascript:alert(1))",
      "```",
    ].join("\n");
    const result = prepareMarkdown(input, defaults);
    expect(result.markdown).toBe(input);
    expect(result.links).toEqual([]);
  });

  it("strips remote images nested inside links", () => {
    const result = prepareMarkdown("[![thumb](https://a.co/t.png)](https://a.co/page)", defaults);
    expect(result.markdown).toBe("[thumb](https://a.co/page)");
    expect(result.links).toEqual([{ label: "thumb", url: "https://a.co/page" }]);
  });
});
