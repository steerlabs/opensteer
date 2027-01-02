import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import type { HarnessId } from "@opensteer/core";

/**
 * Whether this computer's `pcc run` returns the files that are named, and only those. With older
 * tools the words for it would be wrong. Asked for each Run: the tools can change under a Runner.
 */
export function pccRunReturnsNamedFiles(tools = "/opt/opensteer-pcc"): boolean {
  try {
    return readFileSync(join(tools, "pcc.py"), "utf8").includes('"--bring"');
  } catch {
    return false;
  }
}

/** Whether this computer has a monthly plan, so its size cannot be changed with `pcc size`. */
export function plannedComputer(file = "/run/opensteer-pcc/planned"): boolean {
  return existsSync(file);
}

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

// Asked for heavy commands, agents kept the type check of one package here: 1 to 11 GB each, and with
// forty agents that was what filled the computer. So where others are to be had, name the small ones.
const heavyAway = [
  'A type check, a build, wide lint or 4+ test files can crowd out tasks ("Killed", exit code 137).',
  "`pcc run -- <command>` runs it on another computer, on a project copy with its installed packages. Several run at once.",
  "Files it writes come back only if named: `pcc run --bring dist -- npm run build`, one --bring per path, replaced whole.",
  "Name each /tmp file it needs. It cannot reach servers here.",
  "Exit 75: nothing ran. Don't wait, use `flock -o ~/.heavy <command>`.",
  "For 32 GiB use `pcc run --memory-gib 32 -- <command>` (see `pcc status`) and tell the person.",
].join(" ");
// `-o` keeps a daemon the command leaves behind from holding the lock.
// Not in /tmp: Linux can refuse `sudo` a file there that the person's own user made.
const heavyInTurn =
  '`flock -o ~/.heavy <command>` starts a heavy command (a test suite, a large typecheck or build) once no other task\'s heavy command runs. Side by side they miss test time limits or run out of memory ("Killed", exit code 137).';

/** A shell command prefix made only of fixed words and the current Linux uid. */
export function keepEnvironment(): Readonly<Record<string, string>> {
  return process.platform === "linux"
    ? {
        OPENSTEER_KEEP: `env XDG_RUNTIME_DIR=/run/user/${process.getuid!()} systemd-run --user -E PATH -E OPENSTEER_TASK`,
      }
    : {};
}

/**
 * What a Run on a cloud computer cannot see for itself: that other tasks share it, where a heavy
 * command goes, what outlives the Run, and that nobody sits in front of the computer. A test suite
 * starts one process per processor, so a few at once miss their time limits long before memory is
 * short. Facts only; the agent decides what is heavy.
 */
export function sharedComputerNotice(
  workers: boolean,
  returnsNamedFiles: boolean,
  liveFolder?: string,
  planned = false,
): string {
  return [
    "The person may have closed the page. Decide small things yourself and say what you decided; ask only what only they can answer.",
    "One person's tasks share this computer as one user: `pkill node` ends others' programs too.",
    liveFolder || (workers && returnsNamedFiles ? heavyAway : heavyInTurn),
    "`nohup` or `tmux` jobs can end after your reply. To keep one use `$OPENSTEER_KEEP --unit=<name> <command>` (systemd-run with this task's name, so links open). Variables: `-E PORT=5173`. Failure: `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user show <name> -p Result` (`oom-kill`: out of memory). Enabled services in ~/.config/systemd/user start at boot.",
    "The computer can sleep after quiet minutes, whatever is open. cron and timers do not wake it, an automation does (opensteer:automations). Slow or silent work (a bot, `sleep 3600 && job`) needs `pcc keep-awake -- <command>`.",
    "Link a dev server in your reply, e.g. http://localhost:5173 with its port. For a terminal plugin (opensteer:plugins) use `ttyd -W -O -i 127.0.0.1 -p $PORT tmux new -A -s main`. `-O` keeps websites from typing into it. Editor: `code-server`.",
    // Left to themselves, agents nearly all take :99, and the second one types into the first one's window.
    // Ended by its process: a later shell has no $N, and `pkill -f "Xvfb :"` would end everybody's.
    'There is no screen here, and other agents have their own running. If a program needs a window, start yours: `N=$((RANDOM+10000)); Xvfb :$N -screen 0 1280x800x24 & echo "DISPLAY=:$N, process $!"`. Later commands do not know `$N`: write the numbers out. End only yours: `kill PROCESS`.',
    "`docker` needs `sudo`. Check `df -h /` before large writes. If full, show `du -xh -d1 ~` and ask before deleting.",
    // What it answers says the price, when it takes effect, and to tell the person.
    planned ? undefined : "Over 20 agents at once? First `pcc size big`.",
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
