import { describe, expect, it, vi } from "vitest";
import { markdownSourceTree } from "@opensteer/shared/markdownParser";
import { createMarkdownPreparer, prepareMarkdown } from "./prepare-markdown.js";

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

  it("isolates remote images for the opt-in renderer", () => {
    const result = prepareMarkdown(
      "Look ![a chart](https://a.co/chart.png) and ![](https://b.co/x.png)",
      defaults,
    );
    expect(result.markdown).toContain("\n\n![a chart](https://a.co/chart.png)\n\n");
  });

  it("resolves reference links and keeps referenced images behind the same renderer", () => {
    const result = prepareMarkdown(
      "[docs][ref] ![a chart][img]\n\n[ref]: https://a.co/x\n[img]: https://a.co/c.png",
      defaults,
    );
    expect(result.markdown).toContain("![a chart](https://a.co/c.png)");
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
    expect(continuation.markdown).toContain("\n\n![a chart](https://a.co/chart.png)");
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

vi.mock("@opensteer/shared/markdownParser", { spy: true });

const messages = [
  "Done! Use `map<T>(items[0]!)`.\n\nSee [docs](https://example.org/docs) and [unsafe](javascript:alert(1)).\n\nNext step.",
  "Open [notes](/tmp/report.md:2).\n\nBefore ![plot](./plot.png) after\n\n![remote](https://example.org/image.jpg)\n\nDone.",
  "Read [guide][g] and ![graph][pic].\n\nMore text.\n\n[g]: https://example.org\n[pic]: ./chart.png",
  "[Details](https://example.org)\n\n```md\n[raw](javascript:alert(1))\n\n![raw](./x)\n```\n\n[after](https://a.co)",
  "- [First](https://a.co)\n\n      ![indented](./x)\n\n  [next](https://b.co)\n\n> ![a](./a.png)",
  "Visit www.example.org or mail a@example.org\n\nHello!\n\n<javascript:alert(1)> and <https://example.org>",
  "[before](https://a.co)\n\n<pre>\n\n[raw](javascript:x)\n</pre>\n\n[after](https://b.co)",
  "See [issue](opensteer:thr_00000000-0000-4000-8000-000000000002)\n\n[private](https://user:pass@example.org)",
];

it("matches whole-document output through deltas, replacements and finalization", () => {
  for (const allowed of [true, false]) {
    const options = { allowInternalLinks: allowed, hasTranscriptImages: allowed, streaming: true };
    const stream = createMarkdownPreparer(options);
    for (const message of messages) {
      for (let end = 1; end <= message.length; end += 3) {
        const text = message.slice(0, end);
        expect(stream(text), text).toEqual(prepareMarkdown(text, options));
      }
      expect(stream(message)).toEqual(prepareMarkdown(message, { ...options, streaming: false }));
    }
  }
});

it("skips ordinary code and never sends a finished paragraph back to the parser", () => {
  const parse = vi.mocked(markdownSourceTree);
  parse.mockClear();
  const stream = createMarkdownPreparer({ ...defaults, streaming: true });
  stream("Done! const first = select<T>(items[0]!);");
  expect(parse).not.toHaveBeenCalled();
  const prefix = "See [guide](https://example.org).\n\n";
  stream(prefix);
  stream(prefix + "Working!");
  stream(prefix + "Working! [next](https://a.co)");
  expect(parse.mock.calls.map(([source]) => source)).toEqual([
    prefix,
    "Working! [next](https://a.co)",
  ]);
});
