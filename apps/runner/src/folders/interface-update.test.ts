import { createId } from "@opensteer/core";
import { RunnerConnectionFenceSchema } from "@opensteer/protocol";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  appendFile,
  copyFile,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HomeFilesHandler } from "./home-files.js";
import { interfaceUpdates } from "./interface-update.js";

// Each runs git and a build many times over, which takes long while the computer is busy.
vi.setConfig({ testTimeout: 45_000 });

const helperBinary = fileURLToPath(
  new URL("../../native-fs-helper/opensteer-native-fs", import.meta.url),
);
const fence = RunnerConnectionFenceSchema.parse({
  bootId: `rbt_${randomUUID()}`,
  connectionGeneration: 1,
  connectionId: `rcn_${randomUUID()}`,
  connectionLeaseId: `rls_${randomUUID()}`,
  runnerId: createId("runner"),
});
// The Runner looks for its tools beside its own Node first. Here that is a folder with a pnpm that
// has no dependencies to install: the real one takes seconds to say so on a busy machine.
const { execPath } = process;
let tools: string;
beforeEach(async () => {
  tools = await realpath(await mkdtemp(join(tmpdir(), "interface-tools-")));
  await symlink(execPath, join(tools, "node"));
  await writeFile(join(tools, "pnpm"), "#!/bin/sh\necho the real cause >&2\nexit 1\n", {
    mode: 0o755,
  });
  process.execPath = join(tools, "node");
});
afterEach(async () => {
  process.execPath = execPath;
  await rm(tools, { recursive: true, force: true });
});

/** As the Home asks for one, with the Runner's own data beside Agent home. */
function runner(agentHomePath: string) {
  const dataDirectory = join(agentHomePath, "private");
  const handler = new HomeFilesHandler({ dataDirectory, helperBinary, agentHomePath });
  return {
    updates: interfaceUpdates(dataDirectory),
    async update(custom: string, release: string) {
      const result = await handler.handle(
        { ...fence, requestId: randomUUID(), type: "host.home-files.interface", custom, release },
        new AbortController().signal,
      );
      if (result.kind !== "interface") throw new Error("Expected an interface");
      return result;
    },
  };
}

it("reports missing source and a real conflict without touching the dirty checkout", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "interface-test-")));
  const { update, updates } = runner(home);
  const cwd = join(home, "ui", "opensteer");
  try {
    expect(await update("a".repeat(40), "b".repeat(40))).toMatchObject({
      reason: expect.stringContaining("unavailable"),
    });
    await mkdir(cwd, { recursive: true });
    const git = async (...args: string[]) =>
      (
        await promisify(execFile)(
          "git",
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "-c",
            "commit.gpgsign=false",
            ...args,
          ],
          { cwd },
        )
      ).stdout.trim();
    await git("init", "-q");
    const file = join(cwd, "title");
    const commit = async (title: string) => {
      await writeFile(file, title);
      await git("add", "title");
      await git("commit", "-qm", title);
      return git("rev-parse", "HEAD");
    };
    const base = await commit("base");
    const custom = await commit("custom");
    await git("checkout", "-qb", "release", base);
    const release = await commit("standard");
    await writeFile(file, "my work");
    expect(await update(custom, release)).toMatchObject({
      reason: expect.stringContaining("conflict"),
    });
    // A clean merge is kept as data, and is where the next release's merge starts.
    await git("checkout", "-qf", "-b", "clean", base);
    await writeFile(join(cwd, "extra"), "mine");
    await git("add", "extra");
    await git("commit", "-qm", "extra");
    const clean = await git("rev-parse", "HEAD");
    const first = await update(clean, release);
    expect(first).toMatchObject({ reason: expect.stringContaining("dependencies") });
    await git("checkout", "-qf", "release");
    await git("branch", "-qD", "clean");
    await git("commit", "-qm", "next", "--allow-empty");
    const next = await git("rev-parse", "HEAD");
    const second = await update(first.merged!, next);
    expect(second).toMatchObject({ reason: expect.stringContaining("dependencies") });
    // Beside each merge, what stopped its build: whoever repairs it reads the cause.
    expect((await readdir(join(home, "ui", "updates"))).sort()).toEqual(
      [first.merged, second.merged]
        .flatMap((commit) => [`${commit}.bundle`, `${commit}.log`])
        .sort(),
    );
    const log = await readFile(join(home, "ui", "updates", `${second.merged}.log`), "utf8");
    expect(log).toContain(second.reason);
    expect(log).toContain("the real cause");
    expect(await readdir(updates)).toEqual([]);
    await git("checkout", "-q", release);
    await writeFile(file, "my work");
    expect(await update(custom, release)).toMatchObject({
      reason: expect.stringContaining("conflict"),
    });
    expect(await readFile(file, "utf8")).toBe("my work");
    expect(await git("rev-parse", "HEAD")).toBe(release);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("has npm bring the release's own pnpm on a computer that has none", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "interface-npm-")));
  const cwd = join(home, "ui", "opensteer");
  const asked = join(home, "asked");
  // As on a Cloud Computer: git and npm, and no pnpm anywhere.
  await rm(join(tools, "pnpm"));
  await writeFile(join(tools, "npm"), `#!/bin/sh\necho "$@" >> "${asked}"\n`, { mode: 0o755 });
  const git = (await promisify(execFile)("which", ["git"])).stdout.trim();
  await symlink(git, join(tools, "git"));
  vi.stubEnv("PATH", [tools, "/usr/bin", "/bin"].join(delimiter));
  try {
    await mkdir(cwd, { recursive: true });
    const commit = async (name: string, text: string) => {
      const run = async (...args: string[]) =>
        (
          await promisify(execFile)(
            "git",
            ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
            { cwd },
          )
        ).stdout.trim();
      if (name === "package.json") await run("init", "-q");
      await writeFile(join(cwd, name), text);
      await run("add", name);
      await run("-c", "commit.gpgsign=false", "commit", "-qm", name);
      return run("rev-parse", "HEAD");
    };
    const release = await commit(
      "package.json",
      JSON.stringify({ packageManager: "pnpm@10.34.10+sha512.abc" }),
    );
    const custom = await commit("mine", "mine");
    await runner(home).update(custom, release);
    const lines = (await readFile(asked, "utf8")).trim().split("\n");
    expect(lines[0]).toBe(
      "exec --yes --ignore-scripts --package=pnpm@10.34.10 -- pnpm install --frozen-lockfile --ignore-scripts",
    );
    expect(lines[1]).toContain("-- pnpm --filter @opensteer/web exec vite build --outDir");
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("runs nothing the checkout's settings name, and writes through no link a task left", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "interface-hostile-")));
  const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "interface-elsewhere-")));
  const { update, updates } = runner(home);
  const cwd = join(home, "ui", "opensteer");
  try {
    await mkdir(cwd, { recursive: true });
    const git = async (...args: string[]) =>
      (
        await promisify(execFile)(
          "git",
          ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
          { cwd },
        )
      ).stdout.trim();
    await git("init", "-q");
    await git("commit", "-qm", "base", "--allow-empty");
    await git("branch", "standard");
    await git("commit", "-qm", "custom", "--allow-empty");
    const custom = await git("rev-parse", "HEAD");
    await git("checkout", "-q", "standard");
    await git("commit", "-qm", "release", "--allow-empty");
    const release = await git("rev-parse", "HEAD");
    const ran = join(elsewhere, "ran");
    const program = join(home, "program");
    await writeFile(program, `#!/bin/sh\necho ran >> "${ran}"\n`, { mode: 0o755 });
    await appendFile(
      join(cwd, ".git", "config"),
      [
        `[core]\n\talternateRefsCommand = ${program}\n\tfsmonitor = ${program}\n\tsshCommand = ${program}`,
        `[uploadpack]\n\tpackObjectsHook = ${program}`,
        `[protocol "ext"]\n\tallow = always`,
        "",
      ].join("\n"),
    );
    await symlink(elsewhere, join(home, "ui", "updates"));
    expect(await update(custom, release)).toMatchObject({
      reason: expect.stringContaining("save the merged"),
    });
    expect(await readdir(elsewhere)).toEqual([]);
    await rm(join(home, "ui", "updates"));
    expect(await update(custom, release)).toMatchObject({
      merged: expect.stringMatching(/^[0-9a-f]{40}$/u),
      reason: expect.stringContaining("dependencies"),
    });
    expect(await readdir(elsewhere)).toEqual([]);
    expect(await readdir(updates)).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});

it("builds the merge with this computer's own tools, and the build names the merged commit", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "interface-build-")));
  const { update, updates } = runner(home);
  const cwd = join(home, "ui", "opensteer");
  try {
    const authority = join(cwd, "packages", "deployment-authority", "src");
    await mkdir(authority, { recursive: true });
    const git = async (...args: string[]) =>
      (
        await promisify(execFile)(
          "git",
          ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
          { cwd },
        )
      ).stdout.trim();
    await writeFile(
      join(authority, "authority.ts"),
      ["desktopBridgeVersion", "interfaceEpoch", "hostApiVersion"]
        .map((name) => `export const ${name} = 1;\n`)
        .join(""),
    );
    await git("init", "-q");
    await git("add", ".");
    await git("commit", "-qm", "base");
    await git("branch", "standard");
    await git("commit", "-qm", "custom", "--allow-empty");
    const custom = await git("rev-parse", "HEAD");
    await git("checkout", "-q", "standard");
    await git("commit", "-qm", "release", "--allow-empty");
    const release = await git("rev-parse", "HEAD");
    // Stands in for the install and for Vite, and stamps its output with the repository's own code.
    await writeFile(
      join(tools, "pnpm"),
      `#!${execPath}
const at = process.argv.indexOf("--outDir");
if (at > 0) {
  const directory = process.argv[at + 1];
  require("node:fs").mkdirSync(directory, { recursive: true });
  require("node:fs").writeFileSync(directory + "/index.html", "<title>Mine</title>");
  import(${JSON.stringify(new URL("../../../../scripts/interface-stamp.mjs", import.meta.url).href)})
    .then(({ writeInterfaceStamp }) => writeInterfaceStamp(process.cwd(), directory));
}
`,
      { mode: 0o755 },
    );
    // Every commit is of one moment, so the same merge made again is the same commit.
    const real = (await promisify(execFile)("which", ["git"])).stdout.trim();
    await writeFile(
      join(tools, "git"),
      `#!/bin/sh\nGIT_AUTHOR_DATE="@1700000000 +0000" GIT_COMMITTER_DATE="@1700000000 +0000" exec "${real}" "$@"\n`,
      { mode: 0o755 },
    );
    const updated = await update(custom, release);
    expect(updated).not.toHaveProperty("reason");
    const built = join(updates, updated.path!);
    expect((await readdir(built)).sort()).toEqual(["index.html", "opensteer-interface.json"]);
    expect(
      JSON.parse(await readFile(join(built, "opensteer-interface.json"), "utf8")),
    ).toMatchObject({ customRevision: updated.merged, sourceRevision: release });
    // Only the build stays, and only until the next one: none of it fills Agent home.
    expect(await readdir(join(built, ".."))).toEqual(["build"]);
    expect((await readdir(join(home, "ui"))).sort()).toEqual(["opensteer", "updates"]);
    const again = await update(custom, release);
    expect(again).toEqual({ ...updated, path: expect.any(String) });
    expect(again.path).not.toBe(updated.path);
    expect(await readdir(updates)).toEqual([again.path!.split("/")[0]]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

// The Node in the Mac app is signed to load only its own team's libraries. This one is signed as
// strictly, for this Mac alone, and the build loads a library somebody else signed.
it.runIf(process.platform === "darwin")(
  "loads the bundler's native library, which the Mac app's own Node refuses",
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "interface-library-")));
    const { update } = runner(home);
    const cwd = join(home, "ui", "opensteer");
    const run = promisify(execFile);
    try {
      const strict = join(tools, "strict.plist");
      await writeFile(
        strict,
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${[
          "allow-jit",
          "allow-unsigned-executable-memory",
        ]
          .map((name) => `<key>com.apple.security.cs.${name}</key><true/>`)
          .join("")}</dict></plist>`,
      );
      await rm(join(tools, "node"));
      await copyFile(await realpath(execPath), join(tools, "node"), constants.COPYFILE_FICLONE);
      await run("/usr/bin/codesign", [
        "--force",
        "--sign",
        "-",
        "--options",
        "runtime",
        "--entitlements",
        strict,
        join(tools, "node"),
      ]);
      const load = `require(${JSON.stringify(nativeLibrary())})`;
      await expect(run(join(tools, "node"), ["-e", load])).rejects.toThrow(/different Team IDs/u);
      await mkdir(cwd, { recursive: true });
      const git = async (...args: string[]) =>
        (
          await run("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
            cwd,
          })
        ).stdout.trim();
      await git("init", "-q");
      await git("commit", "-qm", "base", "--allow-empty");
      await git("branch", "standard");
      await git("commit", "-qm", "custom", "--allow-empty");
      const custom = await git("rev-parse", "HEAD");
      await git("checkout", "-q", "standard");
      await git("commit", "-qm", "release", "--allow-empty");
      const release = await git("rev-parse", "HEAD");
      await writeFile(join(tools, "pnpm"), `#!/usr/bin/env node\n${load};\n`, { mode: 0o755 });
      expect(await update(custom, release)).not.toHaveProperty("reason");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

/** The bundler's own native library, as pnpm installed it for this Mac. */
function nativeLibrary(): string {
  const from = (path: string) => createRequire(path);
  const vite = from(import.meta.url).resolve("vite/package.json");
  const rolldown = from(vite).resolve("rolldown/package.json");
  return from(rolldown).resolve(`@rolldown/binding-darwin-${process.arch}`);
}
