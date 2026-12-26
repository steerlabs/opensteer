import { describe, expect, it } from "vitest";
import { stripRefs } from "./stripRefs.js";
import { markdownSourceTree, visitMarkdownSource } from "./markdownParser.js";
import { mentionHandles } from "./mentionHandles.js";

const href = "opensteer:thr_12345678-1234-4234-8234-123456789abc";
describe("stripRefs", () => {
  it.each([
    ["Before [**result**](" + href + ") after.", "Before **result** after."],
    ["[future](OPENSTEER:future_kind?private)", "future"],
    ["[malformed](opensteer://bad)", "malformed"],
    ["[a\\]b](<" + href + '> "title")', "a\\]b"],
    ["![chart](/tmp/a.png)", "chart"],
    ["![chart](./a.png)", "chart"],
    ["[file](file:///tmp/private)", "file"],
    ["[file](//host/private)", "file"],
    ["[file](%2f%2fhost/private)", "file"],
    ["[file](<C:\\work\\a.txt>)", "file"],
    ["<" + href + ">", "Opensteer item"],
    ["<file:///tmp/private>", "File"],
    ["before [unfinished](" + href, "before "],
    ["[ref]: <opensteer:future", ""],
    ["Saved [log](/tmp/a(1.txt) for you.\n\nNext: run it.", "Saved log\n\nNext: run it."],
    ["[a](/tmp/a(1.txt).\r\n\r\nThen [b](/tmp/b(2.txt).\n\nEnd.", "a\r\n\r\nThen b\n\nEnd."],
    ["[log](\n/Users/me/Documents/notes.txt", ""],
    ["See [log](\n\n/Users/me/notes.txt and more\n\nThen run it.", "See log\n\nThen run it."],
    ["[log](</Users/me/(draft) Private/report.txt>", ""],
    ["[log](</Users/me/(a)\n\nPrivate/b.txt> now\n\nThen run it.", "log\n\nThen run it."],
    ["[log](</Users/me/(a)\n\nPrivate/b.txt", ""],
    ["[log](/Users/me/Report(1) Private/b.txt\nand c.txt\n\nThen run it.", "log\n\nThen run it."],
    ["[one][ref] / [ref][] / [ref]\n\n[ref]: " + href + "\n", "one / ref / ref\n\n\n"],
    [
      "[public][ref]\n\n[ref]: https://team.example/c/abc\n[ref]: " + href,
      "[public][ref]\n\n[ref]: https://team.example/c/abc\n",
    ],
    ["![alt][ref]\n\n[ref]: /tmp/private.png", "alt\n\n"],
    ["<span>[file](/private/secret.txt)</span>", "<span>file</span>"],
    ["<b>see [task](" + href + ")</b>", "<b>see task</b>"],
    ['<a href="/Users/me/secret.txt">x</a>', '<a href="">x</a>'],
    ["<img src='file:///Users/me/a.png' alt=\"a\">", '<img src="" alt="a">'],
    ["<a HREF=" + href + ">task</a>", '<a HREF="">task</a>'],
    ['<img srcset="https://ok.example/a.png 1x, /tmp/b.png 2x">', '<img srcset="">'],
    [
      '<a href="https://ok.example" ping="https://ok.example/audit /Users/me/private.txt">Open</a>',
      '<a href="https://ok.example" ping="">Open</a>',
    ],
    [
      '<img srcset="https://ok.example/a.png 1x, https://ok.example/b.png 2x">',
      '<img srcset="https://ok.example/a.png 1x, https://ok.example/b.png 2x">',
    ],
    ['<div>\n<a href="//host/share">x</a>\n</div>', '<div>\n<a href="">x</a>\n</div>'],
    [
      '<a href="https://team.example/c/abc" title="notes">ok</a>',
      '<a href="https://team.example/c/abc" title="notes">ok</a>',
    ],
  ])("sanitizes source and stays idempotent: %s", (source, expected) => {
    expect(stripRefs(source)).toBe(expected);
    expect(stripRefs(stripRefs(source))).toBe(expected);
  });

  it("retains the legacy bridge local/network image policy", () => {
    const text =
      "![chart](</tmp/a%20b.png>) ![ref][img] `![](/tmp/a.png)` ![web](https://example.com/a.png)\n\n[img]: file:///tmp/b.png";
    expect(stripRefs(text)).toBe(
      "chart ref `![](/tmp/a.png)` ![web](https://example.com/a.png)\n\n",
    );
    for (const path of [
      "~/a.png",
      "../a.png",
      "file://host/a.png",
      String.raw`\\host\a.png`,
      "%2F%2Fhost/a.png",
    ]) {
      expect(stripRefs(`![alt](<${path}>)`)).toBe("alt");
    }
  });

  it("preserves unrelated Markdown and code exactly", () => {
    const source =
      "# Heading\n\n[team](https://team.example/c/a) [web](https://example.test) ![remote](https://example.test/image.png)\n\n`[literal](" +
      href +
      ")`\n\n```md\n[x](/tmp/file)\n```\n\n\\[escaped](" +
      href +
      ")";
    expect(stripRefs(source)).toBe(source);
  });

  it.each([
    [`[outer [inner](${href})](/Users/me/Opensteer/private.txt)`, "outer inner"],
    [
      `[outer [middle [inner](${href})](/Users/me/Opensteer/inner.txt)](/Users/me/Opensteer/private.txt)`,
      "outer middle inner",
    ],
    [`[outer [inner](${href})](${href})`, "outer inner"],
  ])("removes private links activated by its own edits: %s", (source, expected) => {
    const result = stripRefs(source);
    expect(result).toBe(expected);
    expect(result).not.toMatch(/opensteer:|\/Users\/me\/Opensteer\//iu);
    expect(stripRefs(result)).toBe(result);
  });

  it("never adds handles inside labels or across replacement and definition boundaries", () => {
    for (const source of [
      "[word ](" + href + ")@tim-agent",
      "[see @tim-agent](" + href + ")",
      "[x](" + href + ")\n\n[ref]: " + href + "\n@tim-agent",
      "[web @tim-agent](https://team.example/c/x) [see @other-agent](" + href + ")",
      "@tim-agent [see @tim-agent](" + href + ")",
    ]) {
      const original = new Set(mentionHandles(source));
      const result = stripRefs(source);
      expect(mentionHandles(result).every((handle) => original.has(handle))).toBe(true);
      expect(stripRefs(result)).toBe(result);
    }
    expect(stripRefs("[word ](" + href + ")@tim-agent")).toBe("word \\@tim-agent");
  });

  it("neutralizes remaining link syntax when deeply nested edits reach the reparse limit", () => {
    const prefix = `[web](https://example.test) \`[code](${href})\`\n\n`;
    let nested = "inner @hidden-agent";
    for (let depth = 0; depth < 80; depth++) nested = `[outer ${nested}](${href})`;
    const source = prefix + nested;
    const result = stripRefs(source);
    const destinations: string[] = [];
    visitMarkdownSource(markdownSourceTree(result), (node) => {
      if (node.type === "link" || node.type === "image" || node.type === "definition")
        destinations.push(node.url);
    });
    expect(destinations).toEqual(["https://example.test"]);
    expect(result.startsWith(prefix)).toBe(true);
    expect(mentionHandles(result)).toEqual([]);
    expect(stripRefs(result)).toBe(result);
  });
});
