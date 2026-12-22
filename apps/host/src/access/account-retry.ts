import { AccountUnreachable } from "./account-directory-client.js";

const firstRetryMs = 2_000;
/** Kept short, so a network that comes back is noticed in seconds, however long it was away. */
const unreachableRetryMs = 10_000;
const refusedRetryMs = 5 * 60_000;

/**
 * How one loop of this Host asks the Account again. Without an answer (asleep, no network yet) it
 * keeps asking within seconds; an Account that answers with a failure is left alone for longer
 * each time. The two are counted apart: an outage leaves no long wait for the failure after it. A
 * random half of each wait keeps many Hosts from asking together.
 */
export class AccountRetry {
  readonly #wait: ((error: unknown, failures: number) => number) | undefined;
  #failures = 0;
  #unreachable = false;

  constructor(wait?: (error: unknown, failures: number) => number) {
    this.#wait = wait;
  }

  /** Whether the last attempt failed. */
  get failing(): boolean {
    return this.#failures > 0;
  }

  succeeded(): void {
    this.#failures = 0;
  }

  /** An attempt failed: how long to wait, and whether to report it (an outage is reported once). */
  failed(error: unknown): { readonly waitMs: number; readonly report: boolean } {
    const unreachable = error instanceof AccountUnreachable;
    this.#failures = unreachable === this.#unreachable ? this.#failures + 1 : 1;
    this.#unreachable = unreachable;
    const longest = unreachable ? unreachableRetryMs : refusedRetryMs;
    const wait = Math.min(longest, firstRetryMs * 2 ** (this.#failures - 1));
    return {
      waitMs: this.#wait?.(error, this.#failures) ?? Math.round((wait / 2) * (1 + Math.random())),
      report: !unreachable || this.#failures === 1,
    };
  }
}
