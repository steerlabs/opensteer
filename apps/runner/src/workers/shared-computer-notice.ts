import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HarnessId } from "@opensteer/core";

/**
 * Whether this computer's `pcc run` takes the project's folder along and waits for a turn here
 * where no other computer is to be had. A computer keeps the tools it was made with for months, so
 * the file that came with it decides. Asked for each Run: the tools can change under a Runner.
 */
export const pccRunTakesFolder = (tools = "/opt/opensteer-pcc") =>
  existsSync(join(tools, "pcc_run.py"));

const comesBack =
  "Project changes come back from that computer. Other files, such as in /tmp, do not. It cannot reach servers or databases running here.";
// One command for heavy work, whether or not the person lets it use other computers.
const heavyElsewhere = [
  'Other tasks run on this computer at the same time, and heavy commands (a test suite, a large typecheck or build) side by side miss test time limits or run out of memory ("Killed", exit code 137).',
  "Use `pcc run -- <command>`. If extra computers are off, it waits its turn here. Otherwise it runs on a separate computer, on a copy of this project with its installed packages.",
  comesBack,
  "If a whole-repo check fills 16 GB, try one package at a time (`pnpm -r --workspace-concurrency=1 typecheck`).",
].join(" ");
// Asked for heavy commands, agents kept the type check of one package here: 1 to 11 GB each, and with
// forty agents that was what filled the computer. So where others are to be had, name the small ones.
const heavyAway = [
  'Dozens of tasks can share this computer. A type check, a build, a wide lint and more than three test files belong on one of their own, small as they look: side by side they fill it, miss test time limits or end with "Killed" (exit code 137).',
  "`pcc run -- <command>` runs one there, on a copy of this project with its installed packages, after 5 to 40 s. Several run at once.",
  comesBack,
].join(" ");
// `-o` keeps a daemon the command leaves behind from holding the lock.
const heavyInTurn =
  'Other tasks run on this computer at the same time. `flock -o /tmp/heavy <command>` starts a heavy command (a test suite, a large typecheck or build) once no other task\'s heavy command runs. Side by side they miss test time limits or run out of memory ("Killed", exit code 137).';

/**
 * What a Run on a cloud computer cannot see for itself: that other tasks share it, where a heavy
 * command goes, what outlives the Run, and that nobody sits in front of the computer. A test suite
 * starts one process per processor, so a few at once miss their time limits long before memory is
 * short. Facts only; the agent decides what is heavy.
 */
export function sharedComputerNotice(workers: boolean, takesFolder: boolean): string {
  return [
    takesFolder ? (workers ? heavyAway : heavyElsewhere) : heavyInTurn,
    'Jobs left with `nohup` or `tmux` can end minutes after your reply. To keep one running use `XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user --unit=<name> --setenv=PATH="$PATH" <command>`. If it fails, check `systemctl --user show <name> -p Result`. `oom-kill` means out of memory. Enabled services in ~/.config/systemd/user also start after reboot.',
    "The computer sleeps when none of your programs and no container runs on it. cron and timers do not wake it, an automation does (opensteer:automations).",
    "The person and Opensteer browser cannot reach localhost. Publish a dev server as a plugin page using a `start` server here with `page` and `sourceOnTarget` (opensteer:plugins). For a terminal use `ttyd -W -O -i 127.0.0.1 -p $PORT tmux new -A -s main`. Keep `-O` so websites open in a browser here cannot type into the terminal. For an editor use `code-server`.",
    "`docker` needs `sudo`. Check `df -h /` before large writes. If full, show `du -xh -d1 ~` and ask before deleting.",
    workers &&
      !takesFolder &&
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
