import { describe, expect, it } from "vitest";
import { fileDiffCounts, fileDiffs, type FileDiff } from "./file-diff.js";

const drawn = ({ lines }: FileDiff) =>
  lines.map(
    ({ kind, text }) => ({ added: "+", context: " ", gap: "…", removed: "-" })[kind] + text,
  );
const only = (name: string, args: unknown, output = "") => {
  const files = fileDiffs(name, args, output);
  expect(files).toHaveLength(1);
  return files![0]!;
};

describe("what an edit changed, from what each engine sends", () => {
  it.each([
    ["claude/Edit", "Edit", { file_path: "a.ts", old_string: "a\nb", new_string: "a\nc" }],
    ["opencode/edit", "edit", { filePath: "a.ts", oldString: "a\nb", newString: "a\nc" }],
    ["pi/edit", "edit", { path: "a.ts", edits: [{ oldText: "a\nb", newText: "a\nc" }] }],
    [
      "antigravity/replace_file_content",
      "replace_file_content",
      { TargetFile: "a.ts", TargetContent: "a\nb", ReplacementContent: "a\nc" },
    ],
    [
      "antigravity/multi_replace_file_content",
      "multi_replace_file_content",
      {
        TargetFile: "a.ts",
        ReplacementChunks: [{ TargetContent: "a\nb", ReplacementContent: "a\nc" }],
      },
    ],
    [
      "codex/apply_patch",
      "apply_patch",
      {
        changes: [{ path: "a.ts", kind: { type: "update" }, diff: "@@ -1,2 +1,2 @@\n a\n-b\n+c" }],
      },
    ],
    ["one file's hunks alone", "edit", { path: "a.ts", patch: "@@ -1,2 +1,2 @@\n a\n-b\n+c\n" }],
    [
      "opencode/patch",
      "patch",
      { patchText: "*** Begin Patch\n*** Update File: a.ts\n@@\n a\n-b\n+c\n*** End Patch" },
    ],
  ])("%s", (_engine, name, args) => {
    const file = only(name, args);
    expect(file).toMatchObject({ path: "a.ts", change: "changed", added: 1, removed: 1 });
    expect(drawn(file)).toEqual([" a", "-b", "+c"]);
    expect(fileDiffCounts(file)).toBe("1 line added, 1 line removed");
  });

  it("reads the change an engine gives back when its call names only the file", () => {
    const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n a\n-b\n+c";
    expect(drawn(only("edit", { path: "a.ts" }, patch))).toEqual([" a", "-b", "+c"]);
    expect(drawn(only("edit", { path: "a.ts" }, "@@ -1 +1 @@\n-b\n+c"))).toEqual(["-b", "+c"]);
  });

  it("shows a file written whole as its lines", () => {
    const file = only("Write", { file_path: "a.md", content: "one\n\ntwo\n" });
    expect(drawn(file)).toEqual(["+one", "+", "+two"]);
    expect(file).toMatchObject({ added: 3, removed: 0 });
  });

  it("tells files added, deleted and moved apart, one after another", () => {
    const files = fileDiffs(
      "apply_patch",
      {
        changes: [
          { path: "new.ts", kind: { type: "add" }, diff: "x\ny\n" },
          { path: "old.ts", kind: { type: "delete" }, diff: "z\n" },
          {
            path: "from.ts",
            kind: { type: "update", move_path: "to.ts" },
            diff: "@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d\n",
          },
        ],
      },
      "",
    )!;
    expect(
      files.map(({ added, change, movedTo, path, removed }) => [
        path,
        change,
        added,
        removed,
        movedTo,
      ]),
    ).toEqual([
      ["new.ts", "added", 2, 0, undefined],
      ["old.ts", "deleted", 0, 1, undefined],
      ["from.ts", "changed", 2, 2, "to.ts"],
    ]);
    expect(drawn(files[2]!)).toEqual(["-a", "+b", "…", "-c", "+d"]);

    const git = [
      "--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+x",
      "--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-z",
    ].join("\n");
    expect(
      fileDiffs("edit", {}, git)!.map((file) => [file.path, file.change, drawn(file)]),
    ).toEqual([
      ["new.ts", "added", ["+x"]],
      ["old.ts", "deleted", ["-z"]],
    ]);
    expect(only("delete", { path: "gone.ts" })).toMatchObject({ change: "deleted", lines: [] });
  });

  it("draws nothing of a binary file", () => {
    const file = only("apply_patch", {
      changes: [{ path: "logo.png", kind: { type: "add" }, diff: "\u0089PNG\0\0" }],
    });
    expect(file).toMatchObject({ binary: true, lines: [], added: 0 });
  });

  it("reads a huge change, and one whose stored text was cut in the middle", () => {
    const body = Array.from({ length: 20_000 }, (_, at) => `+line ${at}`).join("\n");
    const patch = `--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n${body}`;
    expect(only("edit", { path: "a.ts" }, patch).added).toBe(20_000);
    const cut = `${patch.slice(0, 500)}\n… 99 bytes omitted …\n${patch.slice(-500)}`;
    expect(only("edit", { path: "a.ts" }, cut).added).toBeGreaterThan(50);
  });

  it("says nothing of a call that does not tell what changed", () => {
    expect(fileDiffs("edit", { path: "a.ts" }, "The file has been updated.")).toBeNull();
    expect(fileDiffs("edit", undefined, "")).toBeNull();
    expect(fileDiffs("edit", { path: "a.ts", old_string: "a", new_string: "a" }, "")).toBeNull();
  });
});
