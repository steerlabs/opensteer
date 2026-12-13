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

  it("never modifies links or images inside fenced code blocks, indented code, or inline code", () => {
    const input = [
      "Inline `![img](https://a.co/x.png)` and `[bad](javascript:alert(1))`.",
      "",
      "```md",
      "![img](https://a.co/x.png)",
      "[bad](javascript:alert(1))",
      "```",
      "",
      "    ![a chart](https://example.com/chart.png)",
      "    [bad](javascript:alert(1))",
      "",
      "\t![tabbed](https://example.com/tab.png)",
    ].join("\n");
    const result = prepareMarkdown(input, defaults);
    expect(result.markdown).toBe(input);
    expect(result.links).toEqual([]);
  });

  it("preserves indented and fenced code inside lists and blockquotes while rewriting paragraph continuations", () => {
    const quotedAndListed = [
      ">     ![quoted-code](https://a.co/q.png)",
      ">",
      "> ```md",
      "> ![quoted-fence](https://a.co/qf.png)",
      "> ```",
      "",
      "- item",
      "",
      "      ![list-code](https://a.co/l.png)",
      "",
      "  ```md",
      "  ![list-fence](https://a.co/lf.png)",
      "  ```",
    ].join("\n");
    expect(prepareMarkdown(quotedAndListed, defaults)).toEqual({
      links: [],
      markdown: quotedAndListed,
    });

    // CommonMark indented code cannot interrupt a paragraph; 4 spaces on line 2 is prose.
    const continuation = prepareMarkdown("Hello\n    ![a chart](https://a.co/chart.png)", defaults);
    expect(continuation.markdown).toBe("Hello\n    a chart");
    expect(continuation.links).toEqual([]);
  });

  it("strips disallowed angle-bracket autolinks and collapses removed definitions cleanly", () => {
    const autolink = prepareMarkdown("Never run <javascript:alert(1)>.", defaults);
    expect(autolink.markdown).toBe("Never run javascript:alert(1).");
    expect(autolink.links).toEqual([]);

    const midDef = prepareMarkdown(
      "Para 1 [docs][ref]\n\n[ref]: https://a.co/x\n\nPara 2",
      defaults,
    );
    expect(midDef.markdown).toBe("Para 1 [docs](https://a.co/x)\n\nPara 2");
    expect(midDef.links).toEqual([{ label: "docs", url: "https://a.co/x" }]);
  });

  it("strips remote images nested inside links", () => {
    const result = prepareMarkdown("[![thumb](https://a.co/t.png)](https://a.co/page)", defaults);
    expect(result.markdown).toBe("[thumb](https://a.co/page)");
    expect(result.links).toEqual([{ label: "thumb", url: "https://a.co/page" }]);
  });
});
