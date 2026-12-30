import { isHomeWorkWaiting } from "@opensteer/database";
import type { UserId } from "@opensteer/core";
import { systemClock, type Clock } from "@opensteer/shared/clock";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";

/** Well within an enrollment's seven days, so that one that stands open never runs out. */
const openAgainMs = 24 * 60 * 60_000;

/**
 * Keeps the way in open for the browser beside this Home until it has come in: from the moment the
 * Home has an owner, again after a failure, and again before an enrollment nobody used runs out.
 * The browser dials by itself all the while, so nobody waits for the Home's next start.
 */
export class OwnBrowserDoor {
  readonly #drain: DeadlineDrain;
  readonly #clock: Clock;
  readonly #changed: (() => void) | undefined;
  #stopWaiting: (() => void) | undefined;

  constructor(options: {
    readonly owner: () => Promise<UserId | null>;
    readonly open: (ownerId: UserId) => Promise<{ readonly living: boolean }>;
    readonly onError: (error: unknown) => void;
    readonly clock?: Clock;
    readonly onStartingChanged?: () => void;
  }) {
    const now = options.clock ? () => options.clock!.now() : Date.now;
    this.#clock = options.clock ?? systemClock;
    this.#changed = options.onStartingChanged;
    this.#drain = new DeadlineDrain({
      ...(options.clock ? { clock: options.clock } : {}),
      onError: options.onError,
      drain: async () => {
        const ownerId = await options.owner();
        // Its claim wakes this.
        if (!ownerId) return null;
        try {
          const { living } = await options.open(ownerId);
          return living ? null : new Date(now() + openAgainMs);
        } catch (error) {
          // A restored Home waits for Resume, and one in a move for its end. One that moved is over.
          if (isHomeWorkWaiting(error)) {
            if (error.standing !== "moved") return retryWithBackoff;
            this.endStartup();
            return null;
          }
          throw error;
        }
      },
    });
  }

  /** The Home starts before its browser. A first claim starts the same wait afresh. */
  wake(): void {
    this.#stopWaiting?.();
    this.#stopWaiting = this.#clock.schedule(() => this.endStartup(), 180_000);
    this.#changed?.();
    this.#drain.wake();
  }

  get starting(): boolean {
    return this.#stopWaiting !== undefined;
  }

  /** Only an available placement completes startup. Enrollment alone gives no page a destination. */
  endStartup(): void {
    if (!this.#stopWaiting) return;
    this.#stopWaiting();
    this.#stopWaiting = undefined;
    this.#changed?.();
  }

  /** The pass under way has ended, well or not. */
  async idle(): Promise<void> {
    await this.#drain.settled();
  }

  close(): Promise<void> {
    this.#stopWaiting?.();
    this.#stopWaiting = undefined;
    return this.#drain.close();
  }
}
