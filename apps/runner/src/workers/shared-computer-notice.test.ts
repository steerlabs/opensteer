import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  liveFolderNotice,
  pccRunReturnsNamedFiles,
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
  it("says how a heavy command waits its turn where `pcc run` is off or an older one", () => {
    const alone = sharedComputerNotice(false, false);
    expect(alone).toContain("`flock -o ~/.heavy <command>`");
    expect(alone).toContain("exit code 137");
    expect(alone).not.toContain("pcc run");
    // Older tools bring changes home by themselves, so these words would be wrong there.
    expect(sharedComputerNotice(true, false)).toBe(alone);
  });

  it("says what comes back from another computer, and what to do when none is to be had", () => {
    const notice = sharedComputerNotice(true, true);
    expect(notice).toContain("`pcc run -- <command>`");
    expect(notice).toContain("with its installed packages");
    expect(notice).toContain("come back only if named: `pcc run --bring dist -- ");
    expect(notice).toContain("Name each /tmp file it needs");
    expect(notice).toContain("exit code 137");
    expect(notice).toContain("Exit 75: nothing ran. Don't wait, use `flock -o ~/.heavy <command>`");
  });

  it("names no other computer where the person has them off", () => {
    expect(sharedComputerNotice(false, true)).toBe(sharedComputerNotice(false, false));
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
        for (const named of [false, true]) {
          const before = sharedComputerNotice(workers, named);
          rmSync(file, { force: true });
          expect(liveFolderNotice(file)).toBeUndefined();
          expect(sharedComputerNotice(workers, named, liveFolderNotice(file))).toBe(before);
          writeFileSync(file, "\n");
          expect(sharedComputerNotice(workers, named, liveFolderNotice(file))).toBe(before);
          writeFileSync(file, `${words}\n`);
          const notice = sharedComputerNotice(workers, named, liveFolderNotice(file));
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
    const notice = sharedComputerNotice(true, true);
    expect(notice).toContain("pcc run --memory-gib 32 -- <command>");
    expect(notice).toContain("pcc status");
    expect(notice).toContain("tell the person");
    expect(sharedComputerNotice(true, false)).not.toContain("--memory-gib");
  });

  it("sends small type checks away only where another computer is to be had", () => {
    expect(sharedComputerNotice(true, true)).toContain("A type check, a build");
    expect(sharedComputerNotice(true, true)).toContain("Several run at once");
    expect(sharedComputerNotice(false, true)).not.toContain("Several run at once");
    expect(sharedComputerNotice(false, true)).toContain("a large typecheck");
  });

  it("goes by what the computer has, because an old one keeps its pcc for months", () => {
    const directory = mkdtempSync(join(tmpdir(), "guest-"));
    try {
      expect(pccRunReturnsNamedFiles(directory)).toBe(false);
      writeFileSync(join(directory, "pcc.py"), 'run.add_argument("--clean")');
      writeFileSync(join(directory, "pcc_run.py"), "");
      expect(pccRunReturnsNamedFiles(directory)).toBe(false);
      writeFileSync(join(directory, "pcc.py"), 'run.add_argument("--bring")');
      expect(pccRunReturnsNamedFiles(directory)).toBe(true);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it.each([false, true])(
    "says in a few lines what is different here (new pcc run: %s)",
    (named) => {
      const notice = sharedComputerNotice(true, named);
      for (const fact of [
        "`$OPENSTEER_KEEP --unit=<name> <command>`",
        "`-E PORT=5173`",
        "`ttyd -W -O -i 127.0.0.1 ",
        "systemctl --user show <name> -p Result",
        "oom-kill",
        "cron and timers do not wake it",
        "http://localhost:5173",
        "`docker` needs `sudo`",
        'Xvfb :$N -screen 0 1280x800x24 & echo "DISPLAY=:$N, process $!"`',
        "End only yours: `kill PROCESS`",
        "Over 20 agents at once? First `pcc size big`.",
        "`pkill node` ends others' programs too",
      ])
        expect(notice).toContain(fact);
      expect(notice).not.toContain("cannot reach localhost");
      expect(notice).toContain("needs `pcc keep-awake -- <command>`");
      // Every Run on the computer reads it.
      expect(notice.length).toBeLessThan(2_050);
    },
  );

  it("omits pcc size big on a computer with a monthly plan", () => {
    const notice = sharedComputerNotice(true, true, undefined, true);
    expect(notice).not.toContain("pcc size big");
    expect(sharedComputerNotice(true, true, undefined, false)).toContain("pcc size big");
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
