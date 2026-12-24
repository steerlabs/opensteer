import type { HarnessId } from "@opensteer/core";

/**
 * What a Run on a cloud computer cannot see for itself: that other tasks share it, how a heavy
 * command waits for theirs, what outlives the Run, and that nobody sits in front of the computer. A test suite starts one process per processor, so a few at once miss
 * their time limits long before memory is short. Facts only; the agent decides what is heavy.
 * `-o` keeps a daemon the command leaves behind from holding the lock.
 */
export function sharedComputerNotice(workers: boolean): string {
  return [
    'Other tasks run on this computer at the same time. `flock -o /tmp/heavy <command>` starts a heavy command (a test suite, a large typecheck or build) once no other task\'s heavy command runs. Side by side they miss test time limits or run out of memory ("Killed", exit code 137).',
    "What a command leaves running with `nohup` or `tmux` can end minutes after your reply. `XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user --unit=<name> <command>` goes on until it is done, and an enabled service in ~/.config/systemd/user also starts again after a restart.",
    "The computer sleeps when none of your programs and no container runs on it. cron and timers do not wake it, an automation does (opensteer:automations).",
    "Neither the person nor the Opensteer browser can open this computer's localhost. A dev server reaches the person's computer and phone as a plugin page: a `start` server on this computer with `page` and `sourceOnTarget` (opensteer:plugins). A terminal on this computer is the same with `ttyd -W -O -i 127.0.0.1 -p $PORT tmux new -A -s main`, an editor with `code-server`. Keep `-O`: without it any website open in a browser here can type into the terminal.",
    "`docker` needs `sudo`. With no disk space left no new task can start: see `df -h /` before many gigabytes.",
    workers &&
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
