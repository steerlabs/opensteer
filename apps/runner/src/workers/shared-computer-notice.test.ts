import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  liveFolderNotice,
  pccRunTakesFolder,
  sharedComputerEnvironment,
  sharedComputerNotice,
} from "./shared-computer-notice.js";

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
    const alone = sharedComputerNotice(false, false);
    expect(alone).toContain("`flock -o /tmp/heavy <command>`");
    expect(alone).toContain("exit code 137");
    expect(alone).not.toContain("pcc run");
    const shared = sharedComputerNotice(true, false);
    expect(shared).toContain("`flock -o /tmp/heavy <command>`");
    expect(shared).toContain("with this computer's files");
    expect(shared).not.toContain("on a copy of this project");
  });

  it("names one command for heavy work where the computer's pcc run takes the folder along", () => {
    for (const workers of [false, true]) {
      const notice = sharedComputerNotice(workers, true);
      expect(notice).toContain("`pcc run -- <command>`");
      expect(notice).toContain("with its installed packages");
      expect(notice).toContain("Name each /tmp file it needs");
      expect(notice).toContain("exit code 137");
      expect(notice).not.toContain("flock");
    }
  });

  it("keeps its own words where there is anything but a short text", () => {
    const folder = mkdtempSync(join(tmpdir(), "live-"));
    try {
      const file = join(folder, "live.md");
      writeFileSync(file, "a".repeat(2_048));
      expect(liveFolderNotice(file)).toHaveLength(2_048);
      for (const content of ["a".repeat(2_049), Buffer.from([0xff, 0xfe, 0x00, 0x61]), "a\0b"]) {
        writeFileSync(file, content);
        expect(liveFolderNotice(file)).toBeUndefined();
      }
      rmSync(file);
      mkdirSync(file);
      expect(liveFolderNotice(file)).toBeUndefined();
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it.skipIf(process.platform === "win32")("never waits for a pipe in that place", () => {
    const folder = mkdtempSync(join(tmpdir(), "live-"));
    try {
      const file = join(folder, "live.md");
      expect(spawnSync("mkfifo", [file]).status).toBe(0);
      expect(liveFolderNotice(file)).toBeUndefined();
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it("takes the computer's own words where it has any, and changes nothing where it has none", () => {
    const folder = mkdtempSync(join(tmpdir(), "live-"));
    try {
      const file = join(folder, "live.md");
      const words = "One folder on all machines, not a copy.";
      for (const workers of [false, true]) {
        for (const takesFolder of [false, true]) {
          const before = sharedComputerNotice(workers, takesFolder);
          rmSync(file, { force: true });
          expect(liveFolderNotice(file)).toBeUndefined();
          expect(sharedComputerNotice(workers, takesFolder, liveFolderNotice(file))).toBe(before);
          writeFileSync(file, "\n");
          expect(sharedComputerNotice(workers, takesFolder, liveFolderNotice(file))).toBe(before);
          writeFileSync(file, `${words}\n`);
          const notice = sharedComputerNotice(workers, takesFolder, liveFolderNotice(file));
          expect(notice).toContain(words);
          expect(notice).toContain("One person's tasks share this computer");
          expect(notice).not.toMatch(
            /project copy|copy of this project|computer of its own|come back/,
          );
        }
      }
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  it("names the memory option for a known need and asks the agent to report it", () => {
    for (const workers of [false, true]) {
      const notice = sharedComputerNotice(workers, true);
      expect(notice).toContain("pcc run --memory-gib 32 -- <command>");
      expect(notice).toContain("pcc run --help");
      expect(notice).toContain("pcc status");
      expect(notice).toContain("8 GiB");
      expect(notice).toContain("serial");
      expect(notice).toContain("tell the person");
      expect(notice).toContain("except to a file also changed here");
    }
    expect(sharedComputerNotice(true, false)).not.toContain("--memory-gib");
  });

  it("sends small type checks away only where another computer is to be had", () => {
    // Without one, pcc run lets them wait here for one another.
    expect(sharedComputerNotice(true, true)).toContain("A type check, a build");
    expect(sharedComputerNotice(true, true)).toContain("Several run at once");
    expect(sharedComputerNotice(false, true)).not.toContain("Several run at once");
    expect(sharedComputerNotice(false, true)).toContain("a large typecheck");
    expect(sharedComputerNotice(false, true)).toContain("16 GB");
    expect(sharedComputerNotice(false, true)).toContain("pnpm -r --workspace-concurrency=1");
    expect(sharedComputerNotice(false, true)).toContain(
      "If extra computers are off, it waits its turn here",
    );
  });

  it("goes by what the computer has, because an old one keeps its pcc for months", () => {
    const directory = mkdtempSync(join(tmpdir(), "guest-"));
    try {
      writeFileSync(join(directory, "pcc.py"), "");
      expect(pccRunTakesFolder(directory)).toBe(false);
      writeFileSync(join(directory, "pcc_run.py"), "");
      expect(pccRunTakesFolder(directory)).toBe(true);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it.each([false, true])(
    "says in a few lines what is different here (new pcc run: %s)",
    (takesFolder) => {
      const notice = sharedComputerNotice(true, takesFolder);
      for (const fact of [
        "systemd-run --user -E PATH -E OPENSTEER_TASK --unit=<name> <command>`",
        "`ttyd -W -O -i 127.0.0.1 ",
        "systemctl --user show <name> -p Result",
        "oom-kill",
        "cron and timers do not wake it",
        "http://localhost:5173",
        "`docker` needs `sudo`",
        "Over 20 agents at once? First `pcc size big`.",
        "`pkill node` ends others' programs too",
      ])
        expect(notice).toContain(fact);
      expect(notice).not.toContain("cannot reach localhost");
      // Every Run on the computer reads it.
      expect(notice.length).toBeLessThan(1_650);
    },
  );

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
