import { expect, it } from "vitest";
import { barePaths, inlineCodePath } from "./barePaths.js";
import { parseFileHref } from "./fileHref.js";

const found = (text: string) =>
  barePaths(text).map(({ start, end, href }) => [text.slice(start, end), parseFileHref(href)]);

it.each([
  ["Saved to /home/opensteer/packing.html, open it.", "/home/opensteer/packing.html"],
  ["It is at /home/opensteer/packing.html.", "/home/opensteer/packing.html"],
  ["(/tmp/out/chart-1.png)", "/tmp/out/chart-1.png"],
  ["See ~/notes/trip.md!", "~/notes/trip.md"],
  ["/Users/me/Größe_é.pdf", "/Users/me/Größe_é.pdf"],
  ["C:\\Users\\me\\list.xlsx is there", "C:\\Users\\me\\list.xlsx"],
])("finds the file named in %s", (text, path) => {
  expect(found(text)).toEqual([[path, { path }]]);
});

it("keeps the line, and finds each of several", () => {
  expect(found("/home/a/x.ts:42 and /home/a/y.ts: both")).toEqual([
    ["/home/a/x.ts:42", { path: "/home/a/x.ts", line: 42 }],
    ["/home/a/y.ts", { path: "/home/a/y.ts" }],
  ]);
});

it("keeps the exact range of a marked name and decodes only escaped spaces", () => {
  expect(found('Read "Week 3/summary.mp3", then `/home/a/Two words/a.ts:42`.')).toEqual([
    ["Week 3/summary.mp3", { path: "Week 3/summary.mp3" }],
    ["/home/a/Two words/a.ts:42", { path: "/home/a/Two words/a.ts", line: 42 }],
  ]);
  expect(found("A Week\\ 3/file\\ name.pdf or /tmp/a\\ b.md.")).toEqual([
    ["Week\\ 3/file\\ name.pdf", { path: "Week 3/file name.pdf" }],
    ["/tmp/a\\ b.md", { path: "/tmp/a b.md" }],
  ]);
  for (const [left, right] of [
    ["'", "'"],
    ["“", "”"],
    ["‘", "’"],
  ]) {
    const path = "C:\\Users\\Sam Lee\\100% done.csv";
    expect(found(left + path + right)).toEqual([[path, { path }]]);
  }
});

it("leaves unmarked words, partial names, addresses and commands alone", () => {
  for (const text of [
    "Read Week 3/summary.mp3 and /tmp/Week 3/summary.mp3",
    '"Week 3/summary.mp3',
    "'/tmp/Week 3/summary.mp3”",
    '"https://example.com/Week 3/summary.mp3"',
    '"//share/Week 3/summary.mp3"',
    '"Week 3/../summary.mp3"',
    '"/tmp/Week 3/../summary.mp3"',
    '"/tmp/a\nb.txt"',
    '"/tmp/foo \u200bbar.txt"',
    '"/tmp/x.md /tmp/y.md"',
    "`cat /home/me/file name.txt`",
    "Week\\ 3/../summary.mp3",
  ])
    expect(found(text), text).toEqual([]);
});

it("reads long rows of spaces, quotes and unfinished names once", () => {
  for (const piece of ['"x ', "“x. ", "‘x. ", "a\\ ", "'/home/a ", "a. ", "/home/foo "])
    expect(found(piece.repeat(30_000))).toEqual([]);
});

it.each([
  "https://example.com/home/me/page.html",
  "example.com/home/me/page.html",
  "GET /api/v1/users.json and /assets/app.js",
  "the folder /home/opensteer/projects or /opt/node-v24.1",
  "ls /home/me/*.html /home/{a,b}/x.html",
  "/home/me/../other/x.html",
  "/home/me//x.html",
  "and/home/me/x.html",
  "~//x.html",
  "either/or, 3/4, ~5.5",
])("leaves %s as it is", (text) => {
  expect(found(text)).toEqual([]);
});

it("takes what a terminal wrote, colors and all, without a stray byte in a link", () => {
  const [esc, bell] = ["\u001b", "\u0007"];
  expect(found(`${esc}[32m✓${esc}[0m /home/me/out.html${esc}[0m built`)).toEqual([
    ["/home/me/out.html", { path: "/home/me/out.html" }],
  ]);
  for (const text of [
    `/home/me/o${esc}[1mut.html`,
    `/home/me/${bell}out.html`,
    `/home/me/${esc}]8;;x${bell}out.html`,
    "/home/me/o\u0000ut.html",
    "/home/me/\u202elmth.tuo.html",
    "/home/me/o\u200but.html",
  ])
    expect(found(text), JSON.stringify(text)).toEqual([]);
});

it("never throws, whatever stands in a reply", () => {
  const odd = [..."/~:\\.%#?&<>[]()\"'` \n\t\u0000\u001b\u007f\u0085\u2028\ud800a\udc00Z1é"];
  let seed = 7;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
  for (let round = 0; round < 5_000; round += 1) {
    const middle = Array.from({ length: next() % 12 }, () => odd[next() % odd.length]).join("");
    for (const start of ["/home/", "~/", "C:\\"])
      expect(() => barePaths(`${start}${middle}a.html:${next() % 9}`)).not.toThrow();
  }
});

it("looks through a long row of dots without starting anew at each", () => {
  expect(found(`/home/me/${".".repeat(200_000)}-`)).toEqual([]);
  expect(found(`"/home/me/${"week ".repeat(10_000)}summary.mp3"`)).toEqual([]);
  expect(found("Saved to /home/me/list.html...!")).toEqual([
    ["/home/me/list.html", { path: "/home/me/list.html" }],
  ]);
});

it("keeps inline commands plain while recognizing clear file names with spaces", () => {
  const commands = [
    "git diff src/main.ts",
    "git diff -- src/main.ts",
    "node server.js",
    "cat README.md",
    "npm test src/foo.test.ts",
    "pnpm lint apps/web/src/app.tsx",
    "python3 scripts/check.py",
    "vitest run packages/shared/src/barePaths.test.ts",
    "./scripts/run.sh out.txt",
    "./bin/tool src/main.ts",
    "FOO=1 node server.js",
    "NODE_ENV=test pnpm test src/a.test.ts",
    "PowerShell script.ps1",
    "PowerShell.exe script.ps1",
    "GET api/users.json",
    "COPY package.json app/package.json",
    "App.tsx App.test.tsx",
    "/opt/homebrew/bin/node server.js",
    "/tmp/run.sh --check src/main.ts",
    "cat /tmp/report.txt",
    "cat my\\ file.txt",
    "custom-tool src/index.ts",
  ];
  for (const command of commands) {
    expect(inlineCodePath(command), command).toBeNull();
    expect(found(`Run \`${command}\`.`), command).toEqual([]);
  }
  for (const quoted of [
    'Run "git diff src/main.ts" first.',
    'Try "node server.js" or "cat README.md".',
    'Execute "./scripts/run.sh out.txt".',
  ])
    expect(found(quoted), quoted).toEqual([]);

  const inlineFiles: readonly (readonly [
    string,
    { readonly path: string; readonly line?: number },
  ])[] = [
    ["Week 3/summary.mp3", { path: "Week 3/summary.mp3" }],
    ["Project Notes/Q4 budget.xlsx", { path: "Project Notes/Q4 budget.xlsx" }],
    ["My Report.pdf", { path: "My Report.pdf" }],
    ["Track 01 - Intro.mp3", { path: "Track 01 - Intro.mp3" }],
    ["2026-12-29 Meeting Notes.md", { path: "2026-12-29 Meeting Notes.md" }],
    ["Docs/My Notes.md", { path: "Docs/My Notes.md" }],
    ["Week\\ 3/summary.mp3", { path: "Week 3/summary.mp3" }],
    ["my\\ notes/draft\\ 1.md", { path: "my notes/draft 1.md" }],
    ["/Users/me/My Notes/Week 3/summary.mp3", { path: "/Users/me/My Notes/Week 3/summary.mp3" }],
    ["~/My Documents/project plan.pdf", { path: "~/My Documents/project plan.pdf" }],
    ["C:\\Users\\Sam Lee\\100% done.csv", { path: "C:\\Users\\Sam Lee\\100% done.csv" }],
    ["/home/a/Two words/a.ts:42", { path: "/home/a/Two words/a.ts", line: 42 }],
    ["/Users/me/Node.js guide.pdf", { path: "/Users/me/Node.js guide.pdf" }],
    ["Änderungen 2026/Überblick.pdf", { path: "Änderungen 2026/Überblick.pdf" }],
  ];
  for (const [written, target] of inlineFiles) {
    const matched = inlineCodePath(written);
    expect(matched, written).not.toBeNull();
    expect(parseFileHref(matched!.href), written).toEqual(target);
  }
  expect(found('Open "my draft.pdf" and "meeting notes/final plan.md".')).toEqual([
    ["my draft.pdf", { path: "my draft.pdf" }],
    ["meeting notes/final plan.md", { path: "meeting notes/final plan.md" }],
  ]);
});
