import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { sharedComputerEnvironment, sharedComputerNotice } from "./shared-computer-notice.js";

describe("sharedComputerEnvironment", () => {
  it("lets a workflow of Claude Code use its maker's maximum on a small computer", () => {
    expect(sharedComputerEnvironment(HarnessIdSchema.parse("claude"))).toEqual({
      CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "16",
    });
    expect(sharedComputerEnvironment(HarnessIdSchema.parse("codex"))).toEqual({});
  });
});

describe("sharedComputerNotice", () => {
  it("says how a heavy command waits its turn, and names a worker only where one can be had", () => {
    const alone = sharedComputerNotice(false);
    expect(alone).toContain("`flock -o /tmp/heavy <command>`");
    expect(alone).toContain("exit code 137");
    expect(alone).not.toContain("pcc run");
    expect(sharedComputerNotice(true)).toContain("`pcc run -- <command>`");
  });

  it("says in a few lines what is different here from the person's own computer", () => {
    const notice = sharedComputerNotice(true);
    for (const fact of [
      "systemd-run --user --unit=<name> <command>`",
      "`ttyd -W -O -i 127.0.0.1 ",
      "cron and timers do not wake it",
      "`sourceOnTarget` (opensteer:plugins)",
      "`docker` needs `sudo`",
    ])
      expect(notice).toContain(fact);
    // Every Run on the computer reads it.
    expect(notice.length).toBeLessThan(1_500);
  });

  it.runIf(process.platform === "linux")(
    "the command it names keeps the exit code and is not held by a daemon left behind",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "heavy-"));
      try {
        const run = (script: string) =>
          spawnSync("flock", ["-o", join(directory, "heavy"), "sh", "-c", script], {
            stdio: "ignore",
            timeout: 5_000,
          }).status;
        expect(run("sleep 20 & exit 137")).toBe(137);
        expect(run("exit 0")).toBe(0);
      } finally {
        rmSync(directory, { force: true, recursive: true });
      }
    },
  );
});
