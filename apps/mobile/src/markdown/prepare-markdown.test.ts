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

  it("opens a file an agent only named, outside blocks of code", () => {
    const words = { ...defaults, barePaths: true };
    const text = [
      "Saved to /home/me/packing_list.html, see `/home/me/b.csv`.",
      "```\ncat /home/me/c.md\n```",
      "Run `cat /home/me/d.md`, or [this](/home/me/e.md).",
    ].join("\n\n");
    const { links, markdown } = prepareMarkdown(text, words);
    expect(links.map(({ url }) => url)).toEqual([
      "/home/me/packing_list.html",
      "/home/me/b.csv",
      "/home/me/e.md",
    ]);
    expect(markdown).toContain(
      "Saved to [/home/me/packing\\_list.html](/home/me/packing_list.html), see [/home/me/b.csv](/home/me/b.csv).",
    );
    expect(markdown).toContain("```\ncat /home/me/c.md\n```");
    expect(markdown).toContain("Run `cat /home/me/d.md`");
    // Not a person's own words, not where nothing opens, and not half a name.
    expect(prepareMarkdown(text, defaults).links).toHaveLength(1);
    expect(prepareMarkdown(text, { ...words, allowInternalLinks: false }).links).toEqual([]);
    const arriving = { ...words, streaming: true };
    expect(prepareMarkdown("Saved to /home/me/packing.ht", arriving).links).toEqual([]);
    expect(prepareMarkdown("Saved to /home/me/packing.html, op", arriving).links).toHaveLength(1);
  });

  it("links a file with spaces only when its name is marked", () => {
    const options = { ...defaults, barePaths: true };
    for (const text of [
      "`Week 3/summary.mp3`",
      'Play "Week 3/summary.mp3".',
      "Play Week\\ 3/summary.mp3.",
    ]) {
      const result = prepareMarkdown(text, options);
      expect(
        result.links.map(({ url }) => url),
        text,
      ).toEqual(["Week%203/summary.mp3"]);
      expect(result.markdown).toContain("](Week%203/summary.mp3)");
    }
    for (const text of [
      "Saved to /home/me/Week 3/summary.mp3",
      "`cat /home/me/Week 3/summary.mp3`",
      "/home/me/Week\\ 3/summary.mp3",
    ])
      expect(prepareMarkdown(text, { ...options, streaming: true }).links, text).toEqual([]);
  });

  it("keeps inline commands plain and links clear spaced file names", () => {
    const options = { ...defaults, barePaths: true };
    const commands = [
      "git diff src/main.ts",
      "git diff -- src/main.ts",
      "node server.js",
      "cat README.md",
      "npm test src/foo.test.ts",
      "pnpm test src/app.test.ts",
      "python3 scripts/check.py",
      "./scripts/run.sh out.txt",
      "FOO=1 node server.js",
      "PowerShell script.ps1",
      "GET api/users.json",
      "/opt/homebrew/bin/node server.js",
    ];
    for (const command of commands) {
      const source = `Run \`${command}\`.`;
      const result = prepareMarkdown(source, options);
      expect(result.links, command).toEqual([]);
      expect(result.markdown, command).toBe(source);
    }

    const files: readonly (readonly [string, string, string])[] = [
      ["`Week 3/summary.mp3`", "Week 3/summary.mp3", "Week%203/summary.mp3"],
      ["**`Week 3/summary.mp3`**", "Week 3/summary.mp3", "Week%203/summary.mp3"],
      [
        "`Project Notes/Q4 budget.xlsx`",
        "Project Notes/Q4 budget.xlsx",
        "Project%20Notes/Q4%20budget.xlsx",
      ],
      ["`My Report.pdf`", "My Report.pdf", "My%20Report.pdf"],
      ["`Track 01 - Intro.mp3`", "Track 01 - Intro.mp3", "Track%2001%20-%20Intro.mp3"],
      [
        "`2026-12-29 Meeting Notes.md`",
        "2026-12-29 Meeting Notes.md",
        "2026-12-29%20Meeting%20Notes.md",
      ],
      ["`Docs/My Notes.md`", "Docs/My Notes.md", "Docs/My%20Notes.md"],
      ["`my\\ notes/draft\\ 1.md`", "my\\ notes/draft\\ 1.md", "my%20notes/draft%201.md"],
      [
        "`/Users/me/My Notes/Week 3/summary.mp3`",
        "/Users/me/My Notes/Week 3/summary.mp3",
        "/Users/me/My%20Notes/Week%203/summary.mp3",
      ],
      [
        "`~/My Documents/project plan.pdf`",
        "~/My Documents/project plan.pdf",
        "~/My%20Documents/project%20plan.pdf",
      ],
      ['Open "my draft.pdf".', "my draft.pdf", "my%20draft.pdf"],
      [
        'Read "meeting notes/final plan.md".',
        "meeting notes/final plan.md",
        "meeting%20notes/final%20plan.md",
      ],
    ];
    for (const [text, label, url] of files) {
      const result = prepareMarkdown(text, options);
      expect(result.links, text).toEqual([{ label, url }]);
    }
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

  /**
   * A reply is prepared at every token. Whatever is kept between two of them must not show: each
   * prefix comes out as if it were the first text this app ever prepared.
   */
  it.each([
    [
      "links, images and code",
      "Intro [one](https://a.co/1).\n\nLook ![shot](./shot.png) here\n\n```ts\nconst a = [0]!;\n\nconst b: Map<K, V> = x;\n```\n\n- [two](javascript:alert(1))\n\n  ![remote](https://a.co/c.png)\n\nEnd [three](opensteer:thr_123).",
    ],
    [
      "an address that arrives last",
      "See [the docs][d] and ![chart][c].\n\nMore words <T> here!\n\nAgain [d].\n\n[d]: https://a.co/x\n[c]: https://a.co/c.png",
    ],
    [
      "a fence that a later line reopens",
      "~~~\n[a](https://a.co)\n\n```\n~~~\n\n[b](https://b.co)\n\n```\n[c](https://c.co)",
    ],
    [
      "generic types and plain brackets",
      "Use `T[0]`, a[1] and Promise<T>!\n\nNot [a link] at all.",
    ],
  ])("prepares every prefix of a growing reply on its own: %s", async (_name, reply) => {
    const prefixes = Array.from({ length: reply.length }, (_, index) => reply.slice(0, index + 1))
      // At every line's end and between, where a growing reply changes what it is.
      .filter((prefix, index) => index % 3 === 0 || /\n.?$/u.test(prefix) || prefix === reply);
    const streaming = { ...defaults, streaming: true };
    const grown = prefixes.map((prefix) => prepareMarkdown(prefix, streaming));
    const finished = prepareMarkdown(reply, defaults);
    vi.resetModules();
    const fresh = await import("./prepare-markdown.js");
    // The other way around, so that nothing kept from one text can help or harm the next.
    for (let index = prefixes.length - 1; index >= 0; index -= 1)
      expect(fresh.prepareMarkdown(prefixes[index]!, streaming), prefixes[index]).toEqual(
        grown[index],
      );
    expect(fresh.prepareMarkdown(reply, defaults)).toEqual(finished);
  });

  it("keeps no link a finished reply does not have, though one was read while it grew", () => {
    const streaming = { ...defaults, streaming: true };
    prepareMarkdown("See [the site](https://a.co)", streaming);
    expect(prepareMarkdown("See [the site](https://a.co/private)", streaming).links).toEqual([
      { label: "the site", url: "https://a.co/private" },
    ]);
    expect(prepareMarkdown("See `[the site](https://a.co)`", defaults).links).toEqual([]);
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
