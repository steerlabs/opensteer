import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentInstructionsMaxBytes, type RunnerAgentInstructionsReport } from "@opensteer/protocol";
import { beforeEach, expect, it, vi } from "vitest";

const fsWatchFileSpy = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    watchFile: ((...args: Parameters<typeof actual.watchFile>) => {
      fsWatchFileSpy(...args);
      return actual.watchFile(...args);
    }) as typeof actual.watchFile,
  };
});

import { watchAgentHomeInstructions } from "./agent-instructions-report.js";

beforeEach(() => {
  fsWatchFileSpy.mockClear();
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

it("does not start stat-polling watchFile when directory watches cover Agent home and symlink targets", async () => {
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

    await rm(file);
    await writeFile(target, "# Linked rules\n");
    await symlink("nested/rules.md", file);
    await vi.waitFor(() =>
      expect(report).toHaveBeenLastCalledWith({ status: "present", text: "# Linked rules\n" }),
    );
    expect(fsWatchFileSpy).not.toHaveBeenCalled();
  } finally {
    abort.abort();
    await rm(root, { force: true, recursive: true });
  }
});
