import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  realpath,
  rm,
  symlink,
  writeFile,
  utimes,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createId } from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReplyFolders } from "./reply-folders.js";

describe.skipIf(process.platform === "win32")("a reply's folder", () => {
  const helper = fileURLToPath(
    new URL("../../native-fs-helper/opensteer-native-fs", import.meta.url),
  );
  let root: string;
  let home: string;
  let source: string;
  let cache: string;
  const reply = { runId: createId("run"), bindingGeneration: 1 };
  const first = "Forks/try-" + "a".repeat(32);
  const second = "Forks/try-" + "b".repeat(32);

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "fix-")));
    home = join(root, "home");
    cache = join(root, "private");
    source = join(home, "scores");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "score"), "4");
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  it.each([".", "..", "child"])(
    "finishes saving before the next Run changes an overlapping folder (%s)",
    async (path) => {
      const copies = new ReplyFolders(cache, { helper });
      const saving = copies.save(home, source, reply);
      await copies.beforeRun(join(source, path));
      await writeFile(join(source, "score"), "5");
      expect(await saving).toBe(true);
      expect(await copies.open(home, reply, first)).toEqual({ copied: true });
      expect(await readFile(join(home, first, "score"), "utf8")).toBe("4");
    },
  );

  it("keeps saving while the hourly sweep is in flight", async () => {
    const copies = new ReplyFolders(cache, { helper });
    await mkdir(cache, { mode: 0o700 });
    if (process.platform === "darwin")
      await promisify(execFile)("/usr/bin/xattr", [
        "-w",
        "com.apple.metadata:com_apple_backup_excludeItem",
        "test",
        cache,
      ]);
    await copies.sweep(true);
    const sweep = copies.sweep(true);
    const saved = await copies.save(home, source, reply);
    await sweep;
    expect(saved).toBe(true);
  });

  it.runIf(process.platform === "darwin")("ignores a broken entry it cannot remove", async () => {
    const copies = new ReplyFolders(cache, { helper });
    await mkdir(cache, { mode: 0o700 });
    const broken = join(cache, "stage-broken");
    await writeFile(broken, "partial");
    await promisify(execFile)("chflags", ["uchg", broken]);
    try {
      expect(await copies.save(home, source, reply)).toBe(true);
    } finally {
      await promisify(execFile)("chflags", ["nouchg", broken]);
    }
  });

  it("drops a stuck save for a follow-up, without delaying other folders", async () => {
    const slow = join(root, "slow");
    await writeFile(slow, "#!/bin/sh\nexec sleep 30\n", { mode: 0o700 });
    const copies = new ReplyFolders(cache, { helper: slow });
    const saving = copies.save(home, source, reply);
    await copies.beforeRun(join(home, "other"));
    await copies.beforeRun(source);
    expect(await saving).toBe(false);
    expect(await new ReplyFolders(cache, { helper }).open(home, reply, first)).toEqual({
      reason: "missing",
    });
  });

  it("expires a private save after seven days and purges on demotion, never touching a fork", async () => {
    const copies = new ReplyFolders(cache, { helper });
    expect(await copies.save(home, source, reply)).toBe(true);
    expect(await copies.open(home, reply, first)).toEqual({ copied: true });
    const saved = join(cache, "save-" + reply.runId + "-1");
    await mkdir(join(saved, "tree", "locked"), { mode: 0 });
    const old = new Date(Date.now() - 7 * 86400000);
    await utimes(saved, old, old);
    expect(await copies.open(home, reply, second)).toEqual({ reason: "missing" });
    expect(await readdir(cache)).toEqual([]);
    expect(await copies.save(home, source, reply)).toBe(true);
    await copies.sweep(false);
    expect(await copies.save(home, source, reply)).toBe(false);
    expect(await readdir(cache)).toEqual([]);
    expect(await readFile(join(home, first, "score"), "utf8")).toBe("4");
  });

  it.runIf(process.platform === "darwin")(
    "leaves deny-delete ACLs out of private copies",
    async () => {
      const copies = new ReplyFolders(cache, { helper });
      const chmodACL = promisify(execFile);
      try {
        await chmodACL("chmod", ["+a", "everyone deny delete", join(source, "score")]);
        expect(await copies.save(home, source, reply)).toBe(true);
        const acl = await promisify(execFile)("ls", [
          "-le",
          join(cache, "save-" + reply.runId + "-1", "tree", "score"),
        ]);
        expect(acl.stdout).not.toContain("deny delete");
        await copies.sweep(false);
        expect(await readdir(cache)).toEqual([]);
      } finally {
        await chmodACL("chmod", ["-RN", root]);
      }
    },
  );

  it("lets a waiting open stop immediately without cancelling the save", async () => {
    const copies = new ReplyFolders(cache, { helper });
    const saving = copies.save(home, source, reply);
    const controller = new AbortController();
    const opening = copies.open(home, reply, first, controller.signal);
    controller.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(await saving).toBe(true);
  });

  it("refuses a link above the private store or inside the live path", async () => {
    await symlink(root, join(root, "redirect"));
    const bad = new ReplyFolders(join(root, "redirect", "cache"), { helper });
    expect(await bad.save(home, source, reply)).toBe(false);
    expect(await readdir(root)).not.toContain("cache");
    await symlink(root, join(home, "redirect"));
    const copies = new ReplyFolders(cache, { helper });
    expect(await copies.save(home, join(home, "redirect", "home", "scores"), reply)).toBe(false);
  });

  it("evicts read-only folders and isolates broken entries without following links", async () => {
    const dir = join(source, "modules");
    await mkdir(dir);
    await writeFile(join(dir, "module"), "hello");
    await chmod(dir, 0o555);
    try {
      const copies = new ReplyFolders(cache, { helper, maxBytes: 32768 });
      expect(await copies.save(home, source, reply)).toBe(true);
      const malformed = "save-" + createId("run") + "-1";
      await mkdir(join(cache, malformed, "tree"), { recursive: true });
      await writeFile(join(cache, malformed, "manifest.json"), "{");
      await symlink(source, join(cache, "save-redirect"));
      const next = { ...reply, runId: createId("run") };
      expect(
        await new ReplyFolders(cache, { helper, maxBytes: 32768 }).save(home, source, next),
      ).toBe(true);
      expect(await readdir(cache)).toEqual(["save-" + next.runId + "-1"]);
      expect(await readFile(join(dir, "module"), "utf8")).toBe("hello");
    } finally {
      await chmod(dir, 0o700);
      await rm(source, { recursive: true });
      await new ReplyFolders(cache, { helper }).sweep(false);
    }
  });

  it("reopens A twice after B changes ignored files and the index, without sharing edits", async () => {
    const git = async (cwd: string, ...args: string[]) =>
      (await promisify(execFile)("git", args, { cwd })).stdout;
    await git(source, "init", "-q");
    await writeFile(join(source, ".gitignore"), ".env\n");
    await writeFile(join(source, ".env"), "private A");
    await git(source, "add", "score");
    await symlink("score", join(source, "link"));
    const copies = new ReplyFolders(cache, { helper });
    expect(await copies.save(home, source, reply)).toBe(true);
    await writeFile(join(source, "score"), "8");
    await writeFile(join(source, ".env"), "private B");
    await git(source, "add", "score");
    const restarted = new ReplyFolders(cache, { helper });
    expect(await restarted.open(home, { ...reply, bindingGeneration: 2 }, first)).toEqual({
      reason: "missing",
    });
    const result = await restarted.open(home, reply, first);
    expect(result).toEqual({ copied: true });
    expect(await restarted.open(home, reply, first)).toHaveProperty("reason");
    expect(await restarted.open(home, reply, second)).toEqual(result);
    await writeFile(join(home, first, "link"), "12");
    for (const folder of [first, second]) {
      expect(await git(join(home, folder), "show", ":score")).toBe("4");
      expect(await readFile(join(home, folder, ".env"), "utf8")).toBe("private A");
    }
    expect(await readFile(join(home, second, "score"), "utf8")).toBe("4");
    expect(await readFile(join(source, "score"), "utf8")).toBe("8");
  });

  it("never publishes a partial copy on a full disk", async () => {
    const full = join(root, "full");
    await writeFile(
      full,
      `#!/bin/sh\nmkdir -m 700 "$2" && echo half >"$2/stage-half"\necho '{"reason":"unavailable"}'\n`,
      { mode: 0o700 },
    );
    const copies = new ReplyFolders(cache, { helper: full });
    expect(await copies.save(home, source, reply)).toBe(false);
    expect(await copies.open(home, reply, first)).toEqual({ reason: "unavailable" });
    expect(await new ReplyFolders(cache, { helper }).open(home, reply, first)).toEqual({
      reason: "missing",
    });
    expect(await readdir(cache)).toEqual([]);
  });

  it("keeps a whole version while another writer replaces the live file", async () => {
    const copies = new ReplyFolders(cache, { helper });
    const values = ["a".repeat(8192), "b".repeat(8192)];
    await writeFile(join(source, "score"), values[0]!);
    let stop = false;
    const writing = (async () => {
      let turn = 0;
      while (!stop) {
        await writeFile(join(home, "next"), values[++turn % 2]!);
        await rename(join(home, "next"), join(source, "score"));
      }
    })();
    try {
      const saving = copies.save(home, source, reply);
      const opened = await copies.open(home, reply, first);
      if (await saving) {
        expect(opened).toEqual({ copied: true });
        expect(values).toContain(await readFile(join(home, first, "score"), "utf8"));
      } else expect(opened).toEqual({ reason: "missing" });
    } finally {
      stop = true;
      await writing;
    }
  });

  it("keeps projects with over 5000 entries", async () => {
    for (let i = 0; i < 5010; i += 10) {
      await Promise.all(
        Array.from({ length: 10 }, (_, j) => writeFile(join(source, String(i + j)), "a")),
      );
    }
    const copies = new ReplyFolders(cache, { helper });
    expect(await copies.save(home, source, reply)).toBe(true);
    expect(await copies.open(home, reply, first)).toEqual({ copied: true });
    expect(await readFile(join(home, first, "5009"), "utf8")).toBe("a");
  });

  it("charges allocated blocks even when they are currently shared", async () => {
    await writeFile(join(source, "large"), Buffer.alloc(8 * 1024 ** 2, 65));
    const copies = new ReplyFolders(cache, { helper, maxBytes: 1024 ** 2 });
    expect(await copies.save(home, source, reply)).toBe(false);
    expect(await copies.open(home, reply, first)).toEqual({ reason: "missing" });
  });

  it.each([false, true])(
    "drops the saved project after deletion even when the name is reused (%s)",
    async (replaced) => {
      const copies = new ReplyFolders(cache, { helper });
      expect(await copies.save(home, source, reply)).toBe(true);
      await rm(source, { recursive: true });
      if (replaced) await mkdir(source);
      expect(await copies.open(home, reply, first)).toEqual({ reason: "missing" });
      expect(await readdir(cache)).toEqual([]);
    },
  );

  it("ignores and sweeps the half-written tree after a crash", async () => {
    const stage = join(cache, "stage-interrupted");
    await mkdir(stage, { recursive: true, mode: 0o700 });
    await writeFile(join(stage, "score"), "half");
    const copies = new ReplyFolders(cache, { helper });
    expect(await copies.open(home, reply, second)).toHaveProperty("reason");
    expect(await copies.save(home, source, reply)).toBe(true);
    expect(await readdir(cache)).not.toContain("stage-interrupted");
  });

  it.each(["link", "linked worktree", "git lock", "socket"])("refuses a %s", async (kind) => {
    const socket = createServer();
    try {
      if (kind === "link") await symlink("../", join(source, "escape"));
      if (kind === "linked worktree")
        await writeFile(join(source, ".git"), "gitdir: ../other/.git/worktrees/scores\n");
      if (kind === "git lock") {
        await mkdir(join(source, ".git"));
        await writeFile(join(source, ".git/index.lock"), "");
      }
      if (kind === "socket")
        await new Promise<void>((resolve, reject) =>
          socket.once("error", reject).listen(join(source, "s"), resolve),
        );
      const copies = new ReplyFolders(cache, { helper });
      expect(await copies.save(home, source, reply)).toBe(false);
      expect(await copies.open(home, reply, second)).toHaveProperty("reason");
    } finally {
      socket.close();
    }
  });

  it("can keep the next reply when an old saved tree went missing", async () => {
    const copies = new ReplyFolders(cache, { helper });
    expect(await copies.save(home, source, reply)).toBe(true);
    await rm(join(cache, `save-${reply.runId}-1`, "tree"), { recursive: true });
    const next = { ...reply, runId: createId("run") };
    expect(await copies.save(home, source, next)).toBe(true);
    expect(await readdir(cache)).toEqual(["save-" + next.runId + "-1"]);
    expect(await copies.open(home, reply, second)).toEqual({ reason: "missing" });
    expect(await copies.open(home, next, first)).toEqual({ copied: true });
  });

  it("drops oldest saves, never working folders, and never keeps oversize trees", async () => {
    const copies = new ReplyFolders(cache, { helper, maxBytes: 24576 });
    const later = { runId: createId("run"), bindingGeneration: 1 };
    expect(await copies.save(home, source, reply)).toBe(true);
    expect(await copies.open(home, reply, first)).toEqual({ copied: true });
    await writeFile(join(source, "score"), "56");
    for (let i = 0; i < 2; i++)
      expect(await copies.save(home, source, { ...reply, runId: createId("run") })).toBe(true);
    expect(await copies.save(home, source, later)).toBe(true);
    expect(await copies.open(home, reply, second)).toHaveProperty("reason");
    expect(await copies.open(home, later, second)).toEqual({ copied: true });
    for (let i = 0; i < 50; i++) await writeFile(join(source, String(i)), "789");
    expect(await copies.save(home, source, reply)).toBe(false);
    expect(await readFile(join(home, first, "score"), "utf8")).toBe("4");
    expect(await copies.open(home, later, "Forks/try-" + "d".repeat(32))).toEqual({ copied: true });
  });
});
