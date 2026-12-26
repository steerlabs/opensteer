import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";
import { nodeErrorCode } from "@opensteer/shared/nodeError";

const execute = promisify(execFile);

/** Where the main Runner builds updated interfaces, which the Home reads as `interface-update`. */
export const interfaceUpdates = (dataDirectory: string) => join(dataDirectory, "interface-updates");

/** The end of what a failed step printed that is kept: the cause, not a whole install's progress. */
const keptOutputCharacters = 64 * 1024;

/**
 * The Node this Runner ships with, in `directory`, able to load a library anybody signed. On a Mac
 * the shipped one loads only our own team's, and the bundler is a native library of somebody
 * else's. So the build runs a copy this Mac signed itself, and the Runner's own stays as strict.
 * A Node that does not run away from its place (a package manager's) is not ours, nor strict.
 */
async function buildNode(directory: string, signal: AbortSignal): Promise<string[]> {
  if (process.platform !== "darwin" || basename(process.execPath) !== "node") return [];
  const node = join(directory, "node");
  try {
    await mkdir(directory);
    await copyFile(process.execPath, node, constants.COPYFILE_FICLONE);
    await execute("/usr/bin/codesign", ["--force", "--sign", "-", node], { signal });
    await execute(node, ["--version"], { signal });
    return [directory];
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

/**
 * Merges the person's interface with a release and builds it. The person's checkout is only read.
 *
 * Tasks write in Agent home, so nothing there decides what runs here: commits come out of it by
 * their ids, through a repository of ours that only borrows its objects (its own settings can name
 * programs to run), and the merge goes back as a bundle, which is data, with what a failed build of
 * it printed beside it. The build stays in the Runner's own folder for the Home to read, until the
 * next one.
 */
export async function updateInterface(
  {
    home,
    updates,
    keep,
  }: {
    readonly home: string;
    readonly updates: string;
    /** Saves a new file in a folder of Agent home. */
    readonly keep: (directory: string, name: string, bytes: Uint8Array) => Promise<unknown>;
  },
  custom: string,
  release: string,
  signal: AbortSignal,
) {
  const checkout = join(home, "ui", "opensteer", ".git");
  const bundle = (commit: string) => join(home, "ui", "updates", `${commit}.bundle`);
  const saved = (commit: string) =>
    stat(bundle(commit)).then(
      () => true,
      () => false,
    );
  await rm(updates, { recursive: true, force: true });
  await mkdir(updates, { recursive: true, mode: 0o700 });
  const room = await mkdtemp(join(updates, "update"));
  const work = join(room, "work");
  const source = join(room, "source.git");
  await mkdir(work);
  const env: NodeJS.ProcessEnv = {
    // The Node this Runner ships with first: the one a computer has may be too old for the source.
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
    OPENSTEER_INTERFACE_BASE: release,
  };
  const run = async (command: string, ...args: string[]) =>
    (
      await execute(command, args, { cwd: work, env, signal, maxBuffer: 8 * 1024 * 1024 })
    ).stdout.trim();
  /** The pnpm this computer has. One without, as a Cloud Computer, has npm bring the release's own. */
  const pnpm = async (...args: string[]) => {
    try {
      return await run("pnpm", ...args);
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") throw error;
      const { packageManager } = JSON.parse(await git("show", `${release}:package.json`)) as {
        readonly packageManager?: unknown;
      };
      const [wanted] = /^pnpm@\d+\.\d+\.\d+/u.exec(String(packageManager)) ?? [];
      if (!wanted) throw error;
      return run(
        "npm",
        "exec",
        "--yes",
        "--ignore-scripts",
        `--package=${wanted}`,
        "--",
        "pnpm",
        ...args,
      );
    }
  };
  // The person's own hooks and commit signing are for their commits, and could stop to ask.
  const git = (...args: string[]) =>
    run("git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args);
  const fetch = (from: string, ref: string) => git("fetch", "--no-tags", from, ref);
  let merged: string | undefined;
  let reason = "The saved interface source is unavailable.";
  try {
    await git("init", "-q");
    await git("init", "-q", "--bare", source);
    await writeFile(join(source, "objects", "info", "alternates"), `${checkout}/objects\n`);
    const kept = await saved(custom);
    // A bundle holds only what its release did not, so the release comes first. The checkout
    // spares most of the download.
    if (kept)
      await git("--git-dir", checkout, "rev-parse", "--verify", "HEAD^{commit}")
        .then((head) => fetch(source, head))
        .catch(() => undefined);
    else await fetch(source, custom);
    reason = "The release commit is unavailable.";
    await fetch(source, release).catch(() =>
      fetch("https://github.com/steerlabs/opensteer.git", release),
    );
    reason = "The saved interface source is unavailable.";
    if (kept) await fetch(bundle(custom), "refs/heads/interface");
    await git("checkout", "-q", "-b", "interface", custom);
    reason = "The interface changes conflict with this release.";
    await git(
      "-c",
      "user.name=Opensteer",
      "-c",
      "user.email=opensteer@localhost",
      "merge",
      "--no-ff",
      "--no-edit",
      release,
    );
    const revision = await git("rev-parse", "HEAD");
    reason = "Couldn’t save the merged interface source.";
    // The same merge made again in the same second is the same commit, which is kept already.
    if (!(await saved(revision))) {
      const packed = join(source, "interface.bundle");
      await git("bundle", "create", "-q", packed, "refs/heads/interface", `^${release}`);
      await keep("ui/updates", `${revision}.bundle`, await readFile(packed));
    }
    merged = revision;
    reason = "Couldn’t install the interface dependencies.";
    env.PATH = [...(await buildNode(join(room, "bin"), signal)), env.PATH].join(delimiter);
    await pnpm("install", "--frozen-lockfile", "--ignore-scripts");
    reason = "The merged interface didn’t build.";
    // Beside the source, not in it: a build only names the commit it is of when nothing else is there.
    const built = join(room, "build");
    await pnpm(
      "--filter",
      "@opensteer/web",
      "exec",
      "vite",
      "build",
      "--outDir",
      built,
      "--emptyOutDir",
    );
    await Promise.all(
      [work, source, join(room, "bin")].map((path) => rm(path, { recursive: true, force: true })),
    );
    return { kind: "interface" as const, merged, path: `${basename(room)}/build` };
  } catch (error) {
    await rm(room, { recursive: true, force: true });
    signal.throwIfAborted();
    if (merged)
      await keep(
        "ui/updates",
        `${merged}.log`,
        Buffer.from(`${reason}\n${printed(error)}\n`),
      ).catch(() => undefined);
    return { kind: "interface" as const, reason, ...(merged ? { merged } : {}) };
  }
}

/** What a failed step printed, and how it ended. */
function printed(error: unknown): string {
  const { stdout, stderr } = (error ?? {}) as { stdout?: unknown; stderr?: unknown };
  return [stdout, stderr, error instanceof Error ? error.message : String(error)]
    .filter((text): text is string => typeof text === "string" && text !== "")
    .map((text) => text.slice(-keptOutputCharacters))
    .join("\n");
}
