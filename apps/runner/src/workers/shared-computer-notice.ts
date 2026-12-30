import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { HarnessId } from "@opensteer/core";

/**
 * Whether this computer's `pcc run` takes the project's folder along and waits for a turn here
 * where no other computer is to be had. A computer keeps the tools it was made with for months, so
 * the file that came with it decides. Asked for each Run: the tools can change under a Runner.
 */
export const pccRunTakesFolder = (tools = "/opt/opensteer-pcc") =>
  existsSync(join(tools, "pcc_run.py"));

/** More would crowd out what else an agent is told about its computers. */
const liveFolderNoticeBytes = 2 * 1024;

/**
 * A computer can say in one file how commands on its other machines work. Then its own words count
 * instead of ours. Without the file, or with anything but a short text in its place, nothing here
 * changes. Asked for each Run, as above.
 */
export function liveFolderNotice(file = "/run/opensteer-pcc/live.md"): string | undefined {
  let descriptor: number | undefined;
  try {
    // Opened without waiting, since a pipe that nobody writes to would hold the whole Runner.
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(descriptor).isFile()) return undefined;
    const bytes = Buffer.alloc(liveFolderNoticeBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > liveFolderNoticeBytes) return undefined;
    const words = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    return words.includes("\0") ? undefined : words.trim() || undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

const comesBack =
  "Changes to the project and /tmp come back, except to a file also changed here. Name each /tmp file it needs. It cannot reach servers here.";
const knownMemory =
  "For 32 GiB use `pcc run --memory-gib 32 -- <command>` (see `pcc run --help`, `pcc status`) and tell the person. If offered, 8 GiB suits light serial work.";
// One command for heavy work, whether or not the person lets it use other computers.
const heavyElsewhere = [
  'Use `pcc run -- <command>` for a large typecheck, build or suite to avoid "Killed" (exit code 137).',
  "If extra computers are off, it waits its turn here. Otherwise it runs on a copy of this project with its installed packages.",
  comesBack,
  knownMemory,
  "If a whole-repo check fills 16 GB, try one package at a time (`pnpm -r --workspace-concurrency=1 typecheck`).",
].join(" ");
// Asked for heavy commands, agents kept the type check of one package here: 1 to 11 GB each, and with
// forty agents that was what filled the computer. So where others are to be had, name the small ones.
const heavyAway = [
  'A type check, a build, a wide lint or more than three test files can crowd out other tasks ("Killed", exit code 137).',
  "`pcc run -- <command>` runs it on another computer, on a project copy with its installed packages. Several run at once.",
  comesBack,
  knownMemory,
].join(" ");
// `-o` keeps a daemon the command leaves behind from holding the lock.
const heavyInTurn =
  '`flock -o /tmp/heavy <command>` starts a heavy command (a test suite, a large typecheck or build) once no other task\'s heavy command runs. Side by side they miss test time limits or run out of memory ("Killed", exit code 137).';

/**
 * What a Run on a cloud computer cannot see for itself: that other tasks share it, where a heavy
 * command goes, what outlives the Run, and that nobody sits in front of the computer. A test suite
 * starts one process per processor, so a few at once miss their time limits long before memory is
 * short. Facts only; the agent decides what is heavy.
 */
export function sharedComputerNotice(
  workers: boolean,
  takesFolder: boolean,
  liveFolder?: string,
): string {
  return [
    "The person may have closed the page. Decide small things yourself and say what you decided; ask only what only they can answer.",
    "One person's tasks share this computer as one user: `pkill node` ends others' programs too.",
    liveFolder || (takesFolder ? (workers ? heavyAway : heavyElsewhere) : heavyInTurn),
    "Jobs left with `nohup` or `tmux` can end after your reply (you are told). To keep one use `XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user -E PATH -E OPENSTEER_TASK --unit=<name> <command>`. If it fails: `systemctl --user show <name> -p Result` (`oom-kill`: out of memory). Enabled services in ~/.config/systemd/user start at boot.",
    "The computer sleeps when no program or container runs. cron and timers do not wake it, an automation does (opensteer:automations).",
    "Link a dev server in your reply, e.g. http://localhost:5173 with its port. For a terminal plugin (opensteer:plugins) use `ttyd -W -O -i 127.0.0.1 -p $PORT tmux new -A -s main`. `-O` keeps websites from typing into it. Editor: `code-server`.",
    "`docker` needs `sudo`. Check `df -h /` before large writes. If full, show `du -xh -d1 ~` and ask before deleting.",
    // What it answers says the price, when it takes effect, and to tell the person.
    "Over 20 agents at once? First `pcc size big`.",
    workers &&
      !takesFolder &&
      !liveFolder &&
      "`pcc run -- <command>` runs a command on a temporary computer of its own, with this computer's files.",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * What an engine is told of a cloud computer in its environment. Claude Code runs as many helpers
 * of one workflow at once as the computer has processors, less two, and at most 16. Helpers mostly
 * wait for the model, so on four processors two of thirty would work and nobody would hear why.
 */
export function sharedComputerEnvironment(engine: HarnessId): Readonly<Record<string, string>> {
  return engine === "claude" ? { CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: "16" } : {};
}
