import { parseMarkdown } from "@opensteer/shared/markdownParser";
import { expect, it } from "vitest";
import { remarkBarePaths } from "./bare-paths.js";

/** What opens in these words, and how the words read, links in brackets. */
function read(text: string, streaming = false) {
  const tree = parseMarkdown(text);
  remarkBarePaths({ streaming })(tree);
  const opens: string[] = [];
  const words = (node: object): string => {
    if ("value" in node) return String(node.value);
    const inner = "children" in node ? (node.children as object[]).map(words).join("") : "";
    if (!("url" in node)) return inner;
    opens.push(String(node.url));
    return `[${inner}]`;
  };
  return { opens, words: words(tree) };
}

it("opens a file an agent only named, in words, in bold and in inline code", () => {
  expect(read("Saved to /home/me/packing.html, open it in any browser.")).toEqual({
    opens: ["/home/me/packing.html"],
    words: "Saved to [/home/me/packing.html], open it in any browser.",
  });
  expect(read("- **/home/me/a.md** and `/home/me/b.csv`").opens).toEqual([
    "/home/me/a.md",
    "/home/me/b.csv",
  ]);
});

it("leaves blocks of code, commands and what is linked already as they are", () => {
  for (const text of [
    "```\ncat /home/me/a.md\n```",
    "    /home/me/a.md",
    "`cat /home/me/a.md`",
    "See https://example.com/home/me/a.html",
  ])
    expect(
      read(text).opens.filter((url) => url.startsWith("/")),
      text,
    ).toEqual([]);
  expect(read("[/home/me/a.md](/home/me/b.md)").opens).toEqual(["/home/me/b.md"]);
});

it("waits for the end of a name that is still being written", () => {
  expect(read("Saved to /home/me/packing.ht", true).opens).toEqual([]);
  expect(read("Saved to /home/me/packing.html, op", true).opens).toEqual(["/home/me/packing.html"]);
});

it("recognizes marked spaces without joining surrounding words", () => {
  for (const text of [
    "`Week 3/summary.mp3`",
    'Play "Week 3/summary.mp3".',
    "Play Week\\ 3/summary.mp3.",
  ])
    expect(read(text).opens, text).toEqual(["Week%203/summary.mp3"]);
  expect(read("Saved to /home/me/Week 3/summary.mp3").opens).toEqual([]);
  expect(read("`cat /home/me/Week 3/summary.mp3`").opens).toEqual([]);
  expect(read("/home/me/Week\\ 3/summary.mp3", true).opens).toEqual([]);
  expect(read("`/home/me/Week 3/summary.mp3`", true).opens).toEqual([
    "/home/me/Week%203/summary.mp3",
  ]);
});

it("keeps inline commands as code and links clear spaced file names", () => {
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
    const result = read(`Run \`${command}\`.`);
    expect(result.opens, command).toEqual([]);
    expect(result.words, command).toBe(`Run ${command}.`);
  }

  const files: readonly (readonly [string, string])[] = [
    ["`Week 3/summary.mp3`", "Week%203/summary.mp3"],
    ["**`Week 3/summary.mp3`**", "Week%203/summary.mp3"],
    ["`Project Notes/Q4 budget.xlsx`", "Project%20Notes/Q4%20budget.xlsx"],
    ["`My Report.pdf`", "My%20Report.pdf"],
    ["`Track 01 - Intro.mp3`", "Track%2001%20-%20Intro.mp3"],
    ["`2026-12-29 Meeting Notes.md`", "2026-12-29%20Meeting%20Notes.md"],
    ["`Docs/My Notes.md`", "Docs/My%20Notes.md"],
    ["`my\\ notes/draft\\ 1.md`", "my%20notes/draft%201.md"],
    ["`/Users/me/My Notes/Week 3/summary.mp3`", "/Users/me/My%20Notes/Week%203/summary.mp3"],
    ["`~/My Documents/project plan.pdf`", "~/My%20Documents/project%20plan.pdf"],
    ['Open "my draft.pdf".', "my%20draft.pdf"],
    ['Read "meeting notes/final plan.md".', "meeting%20notes/final%20plan.md"],
  ];
  for (const [text, url] of files) expect(read(text).opens, text).toEqual([url]);
});
