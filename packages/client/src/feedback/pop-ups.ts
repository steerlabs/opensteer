import type { FailureWords } from "./client-issue.js";

/**
 * Pop-ups, as every app holds them: the one place that tells the person about something that is
 * not on the screen they are looking at. It is done, with Undo; it failed after its own control
 * was gone; another task asks, failed or finished, or a chat said something. What belongs to the task in view is said in the
 * task, what stops the next message is said above the message box, and a failure in Settings or a
 * form is said beside its control.
 *
 * What only confirms leaves by itself, once it has been in view long enough to read. A failure and
 * a question stay until they are closed, acted on or no longer true.
 */
export type PopUpTone = "done" | "failed" | "asking" | "said";

export interface PopUpAction {
  readonly label: string;
  readonly run: () => void;
  /** The pop-up left without its action being taken. */
  readonly lapse?: () => void;
  readonly busy?: boolean;
}

export interface PopUp<Icon extends string = string> {
  /** What happened. */
  readonly title: string;
  /** An access notice keeps the whole grant in view, with its action below on a phone. */
  readonly layout?: "agent-access";
  /** Why, or which one. */
  readonly detail?: string | null | undefined;
  readonly tone?: PopUpTone;
  /** Its own mark, in place of its tone's. */
  readonly icon?: Icon;
  readonly action?: PopUpAction | null | undefined;
  /** Whether it waits to be closed; a failure and a question do unless this says otherwise. */
  readonly stays?: boolean;
  /** Open the place the sentence names. */
  readonly onOpen?: () => void;
  /** The person closed it, which some of what it says has to be told. */
  readonly onClose?: () => void;
}

export interface PopUps<Icon extends string = string> {
  /** Something the person asked for is done. */
  readonly done: (title: string, action?: PopUpAction) => void;
  /** Something the person asked for failed, and its own control is gone. */
  readonly failed: (failure: string | (FailureWords & { readonly action?: PopUpAction })) => void;
  /**
   * What the next press will do, such as close a pinned tab. Said again, it starts over in
   * place. Returns what takes it away once that press has come.
   */
  readonly hint: (message: string, icon: Icon) => () => void;
  /** One that stands for a thing by its name: said again, it changes in place. Returns its close. */
  readonly show: (key: string, popUp: PopUp<Icon>) => () => void;
}

export interface PopUpCard<Icon extends string = string> extends PopUp<Icon> {
  readonly key: string;
  readonly tone: PopUpTone;
  readonly stays: boolean;
}

/** How long a hint stays, and what it says holds. */
export const popUpHintMs = 4_500;
/** How long one that leaves by itself is in view: one with more to read, or to do, is longer. */
const dwellMs = { short: 4_500, long: 8_000 } as const;

export class PopUpStore<Icon extends string = string> implements PopUps<Icon> {
  #cards: readonly PopUpCard<Icon>[] = [];
  /** What is left of each one's time in view. */
  readonly #left = new Map<string, { rest: number }>();
  readonly #listeners = new Set<() => void>();
  #next = 0;

  readonly getSnapshot = (): readonly PopUpCard<Icon>[] => this.#cards;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly done = (title: string, action?: PopUpAction): void => {
    if (title.trim())
      this.#put(`once:${(this.#next += 1)}`, {
        title: title.trim(),
        ...(action ? { action } : {}),
      });
  };

  readonly failed = (
    failure: string | (FailureWords & { readonly action?: PopUpAction }),
  ): void => {
    const words = typeof failure === "string" ? { title: failure, detail: null } : failure;
    // Pressed again and refused again, it is the same failure, not one more.
    if (words.title.trim())
      this.#put(`failed:${words.title}:${words.detail ?? ""}`, { ...words, tone: "failed" });
  };

  readonly hint = (message: string, icon: Icon): (() => void) =>
    this.#put(`hint:${message}`, { title: message, icon }, popUpHintMs);

  readonly show = (key: string, popUp: PopUp<Icon>): (() => void) =>
    this.#put(`show:${key}`, popUp);

  /** The person pressed its action. */
  act(key: string): void {
    const card = this.#cards.find((entry) => entry.key === key);
    this.#leave(key, true);
    card?.action?.run();
  }

  /** The person closed it. */
  close(key: string): void {
    const card = this.#cards.find((entry) => entry.key === key);
    this.#leave(key);
    card?.onClose?.();
  }

  /**
   * Runs the time of these, which are in view and nobody is reading; what is left of it is kept
   * when they stop being. Returns what stops it.
   */
  run(keys: readonly string[]): () => void {
    const since = performance.now();
    const running = keys.flatMap((key) => {
      const time = this.#left.get(key);
      return time ? [{ time, timer: setTimeout(() => this.#leave(key), time.rest) }] : [];
    });
    return () => {
      const spent = performance.now() - since;
      for (const { time, timer } of running) {
        clearTimeout(timer);
        time.rest = Math.max(0, time.rest - spent);
      }
    };
  }

  #put(key: string, popUp: PopUp<Icon>, dwell?: number): () => void {
    const tone = popUp.tone ?? "done";
    const card = {
      ...popUp,
      key,
      tone,
      stays: popUp.stays ?? (tone === "failed" || tone === "asking"),
    };
    if (card.stays) this.#left.delete(key);
    else
      this.#left.set(key, {
        rest: dwell ?? (popUp.detail || popUp.action ? dwellMs.long : dwellMs.short),
      });
    this.#change(
      this.#cards.some((entry) => entry.key === key)
        ? this.#cards.map((entry) => (entry.key === key ? card : entry))
        : [...this.#cards, card],
    );
    return () => this.#leave(key);
  }

  #leave(key: string, acted = false): void {
    const card = this.#cards.find((entry) => entry.key === key);
    if (!card) return;
    this.#left.delete(key);
    this.#change(this.#cards.filter((entry) => entry.key !== key));
    if (!acted) card.action?.lapse?.();
  }

  #change(cards: readonly PopUpCard<Icon>[]): void {
    this.#cards = cards;
    for (const listener of this.#listeners) listener();
  }
}

/**
 * The ones in view, in the order they came. What stays never covers what passes, nor the other way
 * round: each has its own room, the newest first, and one put behind comes back as those leave.
 * With room for `one`, what passes is said first, since it leaves by itself.
 */
export function popUpsInView<Card extends PopUpCard>(
  cards: readonly Card[],
  room: { readonly staying: number; readonly passing: number } | "one",
): readonly Card[] {
  if (room === "one") {
    const next = cards.findLast(({ stays }) => !stays) ?? cards.at(-1);
    return next ? [next] : [];
  }
  const staying = cards.filter(({ stays }) => stays).slice(-room.staying);
  const passing = cards.filter(({ stays }) => !stays).slice(-room.passing);
  const shown = new Set([...staying, ...passing]);
  return cards.filter((card) => shown.has(card));
}
