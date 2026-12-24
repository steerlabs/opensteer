/**
 * What a Run on a cloud computer cannot see for itself: that other tasks share it, and how a heavy
 * command waits for theirs. A test suite starts one process per processor, so a few at once miss
 * their time limits long before memory is short. Facts only; the agent decides what is heavy.
 * `-o` keeps a daemon the command leaves behind from holding the lock.
 */
export function sharedComputerNotice(workers: boolean): string {
  return [
    'Other tasks run on this computer at the same time. `flock -o /tmp/heavy <command>` starts a heavy command (a test suite, a large typecheck or build) once no other task\'s heavy command runs. Side by side they miss test time limits or run out of memory ("Killed", exit code 137).',
    workers &&
      "`pcc run -- <command>` runs a command on a temporary computer of its own, with this computer's files.",
  ]
    .filter(Boolean)
    .join(" ");
}
