import { execFileSync } from "node:child_process";
import type { Dirent } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({
  lstat: null as
    | ((
        path: string,
        real: () => ReturnType<typeof import("node:fs/promises").lstat>,
      ) => ReturnType<typeof import("node:fs/promises").lstat>)
    | null,
  readdir: null as
    | ((
        path: string,
        real: () => ReturnType<typeof import("node:fs/promises").readdir>,
      ) => ReturnType<typeof import("node:fs/promises").readdir>)
    | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: ((...args: Parameters<typeof actual.lstat>) => {
      const real = () => actual.lstat(...args);
      return fsHooks.lstat ? fsHooks.lstat(String(args[0]), real) : real();
    }) as typeof actual.lstat,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      const real = () => actual.readdir(...args);
      return fsHooks.readdir ? fsHooks.readdir(String(args[0]), real) : real();
    }) as typeof actual.readdir,
  };
});

import { FileSearch } from "./file-search.js";

const folders: string[] = [];
afterEach(async () => {
  fsHooks.lstat = null;
  fsHooks.readdir = null;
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

function syntheticDirent(name: string): Dirent {
  return {
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isDirectory: () => false,
    isFIFO: () => false,
    isFile: () => true,
    isSocket: () => false,
    isSymbolicLink: () => false,
    name,
    parentPath: "",
    path: "",
  } as unknown as Dirent;
}

async function runWithConstrainedIo(
  root: string,
  query: string,
  search: FileSearch,
  options: { readonly budgetMs: number; readonly latencyMs?: number; readonly workers?: number },
) {
  const workers = options.workers ?? 4;
  const latencyMs = options.latencyMs ?? 10;
  const controller = new AbortController();
  const timeoutError = new Error("virtual search timeout");
  let virtualNow = Date.now();
  const startNow = virtualNow;
  const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => virtualNow);
  let active = 0;
  let batchCount = 0;
  let peak = 0;
  let started = 0;
  fsHooks.lstat = async (path, real) => {
    const rel = relative(root, path);
    if (!rel || rel.startsWith("..") || rel === ".git") return real();
    started++;
    active++;
    batchCount++;
    peak = Math.max(peak, active);
    try {
      return await real();
    } finally {
      if (--active === 0) {
        virtualNow += Math.ceil(batchCount / workers) * latencyMs;
        batchCount = 0;
        if (virtualNow - startNow >= options.budgetMs) controller.abort(timeoutError);
      }
    }
  };
  try {
    const result = await search.find(root, query, controller.signal);
    return {
      aborted: false,
      entries: result.entries.map(({ kind, path }) => (kind === "directory" ? `${path}/` : path)),
      incomplete: result.incomplete,
      peak,
      started,
      virtualElapsedMs: virtualNow - startNow,
    };
  } catch (error) {
    if (error !== timeoutError) throw error;
    return {
      aborted: true,
      entries: [] as string[],
      incomplete: false,
      peak,
      started,
      virtualElapsedMs: virtualNow - startNow,
    };
  } finally {
    fsHooks.lstat = null;
    dateNowSpy.mockRestore();
  }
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

  it("finds the surviving match after a hundred unstaged deletions", async () => {
    const live = "service/db/seed.sql";
    const old = Array.from({ length: 100 }, (_, i) => `old${i}/seed.sql`);
    const root = await folderWith(live, ...old);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
    git("add", "-f", ".");

    const cached = new FileSearch();
    expect(await find(root, "seed.sql", cached)).toEqual(old.slice(0, 20));
    for (const path of old) await rm(join(root, path));

    // Fresh index filters known unstaged deletions before ranking; cached index verifies live paths.
    expect(await find(root, "seed.sql", new FileSearch())).toEqual([live]);
    expect(await find(root, "seed.sql", cached)).toEqual([live]);

    for (const path of old.slice(75)) await writeFile(join(root, path), "");
    expect(await find(root, "seed.sql", cached)).toEqual(old.slice(75, 95));
    expect(await find(root, "seed.sql", new FileSearch())).toEqual(old.slice(75, 95));
  });

  it("finds a 20th survivor after 2,100 unstaged deletions without starving I/O", async () => {
    const early = Array.from({ length: 19 }, (_, i) => `a${String(i).padStart(4, "0")}/seed.sql`);
    const survivor = "zz/deep/seed.sql";
    const root = await folderWith(...early, survivor);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
    git("init");
    git("add", "-f", ".");
    const blob = git("hash-object", "-w", early[0]!);
    const missing = Array.from(
      { length: 2_100 },
      (_, i) => `z${String(i).padStart(4, "0")}/seed.sql`,
    );
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: root,
      input: missing.map((path) => `100644 ${blob}\t${path}`).join("\n"),
    });

    const outcome = await runWithConstrainedIo(root, "seed.sql", new FileSearch(), {
      budgetMs: 20_000,
      latencyMs: 10,
      workers: 4,
    });
    expect({
      aborted: outcome.aborted,
      entries: outcome.entries,
      incomplete: outcome.incomplete,
    }).toEqual({
      aborted: false,
      entries: [...early, survivor],
      incomplete: false,
    });
    expect(outcome.peak).toBeLessThanOrEqual(2);
    expect(outcome.started).toBeLessThanOrEqual(20);
    expect(outcome.virtualElapsedMs).toBeLessThan(1_000);
  });

  it("returns verified early hits as incomplete when >8,000 stale matches hit slow constrained I/O", async () => {
    const early = Array.from({ length: 19 }, (_, i) => `a${String(i).padStart(4, "0")}/seed.sql`);

    // 1) Fresh Git index: 8,100 known unstaged deletions are excluded before ranking.
    const gitRoot = await folderWith(...early);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: gitRoot, stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
    git("init");
    git("add", "-f", ".");
    const blob = git("hash-object", "-w", early[0]!);
    const missing = Array.from(
      { length: 8_100 },
      (_, i) => `z${String(i).padStart(4, "0")}/seed.sql`,
    );
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: gitRoot,
      input: missing.map((path) => `100644 ${blob}\t${path}`).join("\n"),
    });

    const freshGit = await runWithConstrainedIo(gitRoot, "seed.sql", new FileSearch(), {
      budgetMs: 20_000,
      latencyMs: 10,
      workers: 4,
    });
    expect({
      aborted: freshGit.aborted,
      entries: freshGit.entries,
      incomplete: freshGit.incomplete,
    }).toEqual({
      aborted: false,
      entries: early,
      incomplete: false,
    });
    expect(freshGit.peak).toBeLessThanOrEqual(2);
    expect(freshGit.virtualElapsedMs).toBeLessThan(1_000);

    // 2) Post-cache deletions: 8,100 cached paths disappear on slow storage before verification.
    const walkRoot = await folderWith(...early);
    const staleDir = join(walkRoot, "stale");
    await mkdir(staleDir, { recursive: true });
    const cachedMissing = Array.from({ length: 8_100 }, (_, i) =>
      syntheticDirent(`seed.sql.${String(i).padStart(4, "0")}`),
    );
    fsHooks.readdir = async (path, real) =>
      path === staleDir ? (cachedMissing as unknown as Awaited<ReturnType<typeof real>>) : real();

    const cachedSearch = new FileSearch();
    const postCache = await runWithConstrainedIo(walkRoot, "seed.sql", cachedSearch, {
      budgetMs: 20_000,
      latencyMs: 10,
      workers: 4,
    });
    fsHooks.readdir = null;
    expect({
      aborted: postCache.aborted,
      entries: postCache.entries,
      incomplete: postCache.incomplete,
    }).toEqual({
      aborted: false,
      entries: early,
      incomplete: true,
    });
    expect(postCache.peak).toBeLessThanOrEqual(2);
    expect(postCache.virtualElapsedMs).toBeLessThan(5_000);
    expect(postCache.started).toBeLessThan(1_000);

    // 3) Cancellation mid-tail stops promptly without checking the remaining stale paths.
    const cancelled = await runWithConstrainedIo(walkRoot, "seed.sql", cachedSearch, {
      budgetMs: 100,
      latencyMs: 10,
      workers: 4,
    });
    expect(cancelled.aborted).toBe(true);
    expect(cancelled.entries).toEqual([]);
    expect(cancelled.started).toBeLessThanOrEqual(20);
  });

  it("serves simultaneous queries without superseding either and keeps ignored files hidden when all tracked files vanish", async () => {
    const root = await folderWith("alpha.sql", "beta.sql", "build/out.sql");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init");
    await writeFile(join(root, ".git/info/exclude"), "build\n");
    git("add", "alpha.sql", "beta.sql");

    const search = new FileSearch();
    const [alpha, beta] = await Promise.all([
      find(root, "alpha.sql", search),
      find(root, "beta.sql", search),
    ]);
    expect(alpha).toEqual(["alpha.sql"]);
    expect(beta).toEqual(["beta.sql"]);

    await rm(join(root, "alpha.sql"));
    await rm(join(root, "beta.sql"));
    expect(await find(root, "sql", new FileSearch())).toEqual([]);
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
