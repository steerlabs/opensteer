import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileSearch } from "./file-search.js";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { force: true, recursive: true });
});

async function folderWith(...paths: string[]): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-search-")));
  folders.push(root);
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "");
  }
  return root;
}
const signal = new AbortController().signal;
const find = async (root: string, query: string, search = new FileSearch()) =>
  (await search.find(root, query, signal)).entries.map(({ kind, path }) =>
    kind === "directory" ? `${path}/` : path,
  );

describe("searching a task's folder by name", () => {
  it("finds files and folders, a name before a path, the nearest first", async () => {
    const root = await folderWith(
      "app.ts",
      "src/app/index.ts",
      "src/deep/down/app.ts",
      "src/wrapper.ts",
      "docs/readme.md",
    );
    expect(await find(root, "app")).toEqual([
      "src/app/",
      "app.ts",
      "src/deep/down/app.ts",
      "src/wrapper.ts",
      "src/app/index.ts",
    ]);
    expect(await find(root, "deep/do")).toEqual(["src/deep/down/", "src/deep/down/app.ts"]);
    expect(await find(root, "./docs/read")).toEqual(["docs/readme.md"]);
    // Letters in order are enough once there are three of them.
    expect(await find(root, "wrp")).toEqual(["src/wrapper.ts"]);
    expect(await find(root, "nothing")).toEqual([]);
  });

  it("lists the folder itself before anything is typed", async () => {
    expect(await find(await folderWith(".env", "b.md", "src/a.ts"), "")).toEqual([
      "src/",
      "b.md",
      ".env",
    ]);
  });

  it("leaves out what Git ignores, and what Git lists but is no longer there", async () => {
    const root = await folderWith("kept.log", "gone.log", "build/out.log", ".gitignore");
    await writeFile(join(root, ".gitignore"), "build\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
    git("add", ".");
    await rm(join(root, "gone.log"));
    await writeFile(join(root, "new.log"), "");
    expect((await find(root, "log")).toSorted()).toEqual(["kept.log", "new.log"]);
  });

  it("skips generated folders outside a repository", async () => {
    const root = await folderWith("project/index.ts", "project/node_modules/lib/index.ts");
    expect(await find(root, "index")).toEqual(["project/index.ts"]);
  });

  it("reads the folder once while a mention is typed", async () => {
    const root = await folderWith("first.ts");
    const search = new FileSearch();
    expect(await find(root, "f", search)).toEqual(["first.ts"]);
    await writeFile(join(root, "file.ts"), "");
    expect(await find(root, "fi", search)).toEqual(["first.ts"]);
    expect(await find(root, "file")).toEqual(["file.ts"]);
  });

  it("stays quick over a hundred thousand files", async () => {
    const root = await folderWith("needle.ts");
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    const blob = execFileSync("git", ["hash-object", "-w", "needle.ts"], { cwd: root })
      .toString()
      .trim();
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: root,
      input: Array.from(
        { length: 100_000 },
        (_, index) => `100644 ${blob}\tpackages/p${index % 500}/src/file-${index}.ts`,
      ).join("\n"),
    });
    const search = new FileSearch();
    expect(await find(root, "needle", search)).toEqual(["needle.ts"]);
    const started = performance.now();
    expect(await find(root, "needle", search)).toEqual(["needle.ts"]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
