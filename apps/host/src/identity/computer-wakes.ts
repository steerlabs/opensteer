import type { RunnerId, UserId } from "@opensteer/core";
import type { RunnerRegistry } from "@opensteer/orchestration";
import { delay } from "@opensteer/shared/delay";
import type { WakeAnswer } from "./managed-workspace.js";

/** How long a caller waits for a sleeping computer: a cold start takes well under this. */
const defaultTimeoutMs = 3 * 60_000;
const lookMs = 250;

export interface ComputerWakesOptions {
  readonly runners: Pick<RunnerRegistry, "wakesForWork">;
  /** Asks for the wake until `until` ends, and says what is known of it by then. */
  readonly ask: (runnerId: RunnerId, ownerId: UserId, until: AbortSignal) => Promise<WakeAnswer>;
  readonly name: (runnerId: RunnerId) => Promise<string>;
  readonly timeoutMs?: number;
}

/**
 * Wakes a sleeping computer for a caller who waits for it: an SSH connection, a plugin call, the
 * control of an app. The caller has passed every check of its own before it asks, and passes them
 * all again once the computer is there, because a person may have changed any of it meanwhile.
 */
export class ComputerWakes {
  readonly #options: ComputerWakesOptions;
  /** One wake per computer, shared by everyone who waits for it, each for what they need there. */
  readonly #asking = new Map<
    RunnerId,
    { readonly answer: Promise<WakeAnswer>; readonly end: () => void; waiting: number }
  >();

  constructor(options: ComputerWakesOptions) {
    this.#options = options;
  }

  /** It sleeps and can be woken, or is on its way up. */
  wakes(runnerId: RunnerId): boolean {
    return this.#asking.has(runnerId) || this.#options.runners.wakesForWork(runnerId);
  }

  /**
   * Waits until the computer is `here`, as its caller needs it, and answers null; or says, for the
   * caller, why it did not come. One who leaves ends only their own wait: the computer goes on.
   */
  async wake(input: {
    readonly runnerId: RunnerId;
    readonly ownerId: UserId;
    readonly here: () => boolean;
    readonly signal: AbortSignal;
  }): Promise<string | null> {
    const asking = this.#ask(input.runnerId, input.ownerId);
    let answer: WakeAnswer | undefined;
    void asking.answer.then((known) => {
      answer = known;
    });
    asking.waiting += 1;
    try {
      for (;;) {
        input.signal.throwIfAborted();
        if (input.here()) {
          if (asking.waiting === 1) asking.end();
          return null;
        }
        if (answer !== undefined) return notWoken(await this.#options.name(input.runnerId), answer);
        await delay(lookMs, input.signal);
      }
    } finally {
      asking.waiting -= 1;
    }
  }

  #ask(runnerId: RunnerId, ownerId: UserId) {
    const current = this.#asking.get(runnerId);
    if (current) return current;
    const until = new AbortController();
    const end = () => until.abort();
    const timer = setTimeout(end, this.#options.timeoutMs ?? defaultTimeoutMs);
    timer.unref();
    const asking = {
      answer: this.#options
        .ask(runnerId, ownerId, until.signal)
        .catch((): WakeAnswer => "unconfirmed")
        .finally(() => {
          clearTimeout(timer);
          this.#asking.delete(runnerId);
        }),
      end,
      waiting: 0,
    };
    this.#asking.set(runnerId, asking);
    return asking;
  }
}

function notWoken(name: string, answer: WakeAnswer): string {
  switch (answer) {
    case "accepted":
      return `${name} was asked to wake and is not connected yet. Try again in a minute.`;
    case "unconfirmed":
      return `Opensteer could not confirm that ${name} is waking. Try again in a minute.`;
    case "refused":
      return `${name} was shut down. Only the person can start it.`;
  }
}
