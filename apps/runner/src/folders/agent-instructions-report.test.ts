import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentInstructionsMaxBytes, type RunnerAgentInstructionsReport } from "@opensteer/protocol";
import { beforeEach, expect, it, vi } from "vitest";

const fsWatchFileSpy = vi.hoisted(() => vi.fn());
const fsUnwatchFileSpy = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    unwatchFile: ((...args: Parameters<typeof actual.unwatchFile>) => {
      fsUnwatchFileSpy(...args);
      return actual.unwatchFile(...args);
    }) as typeof actual.unwatchFile,
    watchFile: ((...args: Parameters<typeof actual.watchFile>) => {
      fsWatchFileSpy(...args);
      return actual.watchFile(...args);
    }) as typeof actual.watchFile,
  };
});

import { watchAgentHomeInstructions } from "./agent-instructions-report.js";

beforeEach(() => {
  fsWatchFileSpy.mockClear();
  fsUnwatchFileSpy.mockClear();
});

type Result = RunnerAgentInstructionsReport["result"];

it("reports creation, atomic replacement, and removal of AGENTS.md", async () => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-")));
  const abort = new AbortController();
  const report = vi.fn(async (_result: Result) => undefined);
  const file = join(path, "AGENTS.md");
  try {
    await watchAgentHomeInstructions(path, abort.signal, report);
    expect(report).toHaveBeenLastCalledWith({ status: "missing" });

    await writeFile(file, "# First rules\n");
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# First rules\n" }),
    );

    const temporary = join(path, "AGENTS.md.tmp");
    await writeFile(temporary, "# Replacement rules ✓\n");
    await rename(temporary, file);
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith({
        status: "present",
        text: "# Replacement rules ✓\n",
      }),
    );

    await rm(file);
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "missing" }));
  } finally {
    abort.abort();
    await rm(path, { force: true, recursive: true });
  }
});

it("watches a nested symlink target and applies the live reader's safety limits", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-link-")));
  const home = join(root, "home");
  const target = join(home, "nested", "rules.md");
  const file = join(home, "AGENTS.md");
  const abort = new AbortController();
  const report = vi.fn(async (_result: Result) => undefined);
  const waitForReport = (result: Result) =>
    vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(result), { timeout: 2_000 });
  try {
    await mkdir(join(home, "nested"), { recursive: true });
    await writeFile(target, "# Linked rules\n");
    await symlink("nested/rules.md", file);
    await watchAgentHomeInstructions(home, abort.signal, report);
    expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# Linked rules\n" });

    await writeFile(target, "# Edited through the target path\n");
    await waitForReport({ status: "present", text: "# Edited through the target path\n" });
    await writeFile(target, "é".repeat(agentInstructionsMaxBytes / 2 + 1));
    await waitForReport({
      status: "unusable",
      message: "Agent home instructions file is too large",
    });
    await writeFile(target, Buffer.from([0xff]));
    await waitForReport({
      status: "unusable",
      message: "Agent home instructions are not valid UTF-8",
    });

    await writeFile(join(root, "outside.md"), "Private");
    await rm(file);
    await symlink("../outside.md", file);
    await waitForReport({
      status: "unusable",
      message: "Agent home instructions must be a regular file",
    });
    expect(report.mock.calls).not.toContainEqual([{ status: "present", text: "Private" }]);
  } finally {
    abort.abort();
    await rm(root, { force: true, recursive: true });
  }
});

it("uses directory watch alone for missing or regular AGENTS.md and switches watchFile on only for symlinks", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-idle-")));
  const home = join(root, "home");
  const target = join(home, "nested", "rules.md");
  const file = join(home, "AGENTS.md");
  const abort = new AbortController();
  const report = vi.fn(async (_result: Result) => undefined);
  try {
    await mkdir(join(home, "nested"), { recursive: true });
    await watchAgentHomeInstructions(home, abort.signal, report);
    expect(fsWatchFileSpy).not.toHaveBeenCalled();

    await writeFile(file, "# Regular file\n");
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# Regular file\n" }),
    );
    expect(fsWatchFileSpy).not.toHaveBeenCalled();

    // Switching AGENTS.md to a symlink turns on 500 ms watchFile polling.
    await rm(file);
    await writeFile(target, "# Linked rules\n");
    await symlink("nested/rules.md", file);
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# Linked rules\n" }),
    );
    expect(fsWatchFileSpy).toHaveBeenCalledTimes(1);

    // Replacing the symlink with a regular file turns watchFile back off.
    await rm(file);
    await writeFile(file, "# Back to regular\n");
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# Back to regular\n" }),
    );
    expect(fsUnwatchFileSpy).toHaveBeenCalledTimes(1);
    expect(fsWatchFileSpy).toHaveBeenCalledTimes(1);
  } finally {
    abort.abort();
    await rm(root, { force: true, recursive: true });
  }
});

it("sees a symlink target created between the read that missed it and the start of the poll", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-between-")));
  const abort = new AbortController();
  const report = vi.fn(async (_result: Result) => undefined);
  // Called just before the poll starts, so its first look already finds the file.
  fsWatchFileSpy.mockImplementationOnce(() =>
    writeFileSync(join(home, "rules.md"), "# Just in between\n"),
  );
  try {
    await symlink("rules.md", join(home, "AGENTS.md"));
    await watchAgentHomeInstructions(home, abort.signal, report);
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# Just in between\n" }),
    );
  } finally {
    abort.abort();
    await rm(home, { force: true, recursive: true });
  }
});

it("recovers symlink targets (created later, deleted/recreated, missing folder, replaced link) and rejects outside targets", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-dangling-")));
  const home = join(root, "home");
  const file = join(home, "AGENTS.md");
  const abort = new AbortController();
  const report = vi.fn(async (_result: Result) => undefined);
  const waitForReport = (result: Result) =>
    vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(result), { timeout: 3_000 });
  try {
    await mkdir(join(home, "nested"), { recursive: true });

    // 1. Target created later (nested/ exists, nested/rules.md missing).
    const rules = join(home, "nested", "rules.md");
    await symlink("nested/rules.md", file);
    await watchAgentHomeInstructions(home, abort.signal, report);
    expect(report).toHaveBeenLastCalledWith({ status: "missing" });
    expect(fsWatchFileSpy).toHaveBeenCalled();

    await writeFile(rules, "# Created later\n");
    await waitForReport({ status: "present", text: "# Created later\n" });

    // 2. Target deleted and recreated.
    await rm(rules);
    await waitForReport({ status: "missing" });
    await writeFile(rules, "# Recreated\n");
    await waitForReport({ status: "present", text: "# Recreated\n" });

    // 3. Intermediate folder missing and created later.
    await rm(file);
    await symlink("deep/sub/rules.md", file);
    await waitForReport({ status: "missing" });
    await mkdir(join(home, "deep", "sub"), { recursive: true });
    await writeFile(join(home, "deep", "sub", "rules.md"), "# Deep rules\n");
    await waitForReport({ status: "present", text: "# Deep rules\n" });

    // 4. Link replaced by a link to another file (and subsequent edits observed).
    await mkdir(join(home, "other"), { recursive: true });
    const other = join(home, "other", "second.md");
    await writeFile(other, "# Second target\n");
    await rm(file);
    await symlink("other/second.md", file);
    await waitForReport({ status: "present", text: "# Second target\n" });
    await writeFile(other, "# Second target edited\n");
    await waitForReport({ status: "present", text: "# Second target edited\n" });

    // 5. Link pointing outside Agent home never exposes outside contents when created.
    await rm(file);
    await symlink("../outside-missing.md", file);
    await waitForReport({ status: "missing" });
    await writeFile(join(root, "outside-missing.md"), "Private");
    await waitForReport({
      status: "unusable",
      message: "Agent home instructions must be a regular file",
    });
    expect(report.mock.calls).not.toContainEqual([{ status: "present", text: "Private" }]);
  } finally {
    abort.abort();
    await rm(root, { force: true, recursive: true });
  }
});

it("recovers and re-attaches when Agent home is moved away and replaced with a new folder", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-instructions-replace-")));
  const home = join(root, "home");
  const movedAway = join(root, "home-old");
  const replacement = join(root, "home-new");
  const abort = new AbortController();
  const report = vi.fn(async (_result: Result) => undefined);
  const waitForReport = (result: Result) =>
    vi.waitFor(() => expect(report).toHaveBeenLastCalledWith(result), { timeout: 4_000 });
  try {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "AGENTS.md"), "# Original home\n");
    await watchAgentHomeInstructions(home, abort.signal, report);
    expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# Original home\n" });

    // Prepare replacement folder outside home with a new AGENTS.md already inside it.
    await mkdir(replacement, { recursive: true });
    await writeFile(join(replacement, "AGENTS.md"), "# Restored home\n");

    // Move Agent home away, wait for the missing-folder report, then move the new folder in.
    await rename(home, movedAway);
    await waitForReport({ status: "unusable", message: `${home} is missing` });
    await rename(replacement, home);
    await waitForReport({ status: "present", text: "# Restored home\n" });

    // Editing AGENTS.md in the new folder is seen promptly by the re-attached watcher.
    await writeFile(join(home, "AGENTS.md"), "# Edited in restored home\n");
    await waitForReport({ status: "present", text: "# Edited in restored home\n" });
  } finally {
    abort.abort();
    await rm(root, { force: true, recursive: true });
  }
});
