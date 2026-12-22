import { AccountUnreachable } from "./account-directory-client.js";

const firstRetryMs = 2_000;
/** Nobody hears an attempt that reaches nobody: it stays frequent, so a network that returns is noticed. */
const unreachableRetryMs = 10_000;
const refusedRetryMs = 5 * 60_000;

/**
 * How long this Host waits before it asks the Account again, after `failures` in a row of which
 * `error` is the last. With no answer at all (asleep, no network yet) it keeps asking within
 * seconds; an Account that answered with a failure is left alone for longer each time. A random
 * half of the wait keeps many Hosts from asking together.
 */
export function accountRetryDelay(error: unknown, failures: number): number {
  const longest = error instanceof AccountUnreachable ? unreachableRetryMs : refusedRetryMs;
  const delay = Math.min(longest, firstRetryMs * 2 ** (failures - 1));
  return Math.round((delay / 2) * (1 + Math.random()));
}

/** Whether a failure is worth reporting: being out of reach is, once, until something else happens. */
export function reportsAccountFailure(error: unknown, failures: number): boolean {
  return failures === 1 || !(error instanceof AccountUnreachable);
}
