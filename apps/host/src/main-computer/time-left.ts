/** A time is said once it was measured for this long. */
const measuredForMs = 60_000;
/** The speed is that of the last minutes: the line may be another one than an hour ago. */
const windowMs = 5 * 60_000;
/** Looked at every second. After a longer gap this computer slept, and nothing before it counts. */
const asleepMs = 10_000;

/** The minutes people speak in: 1 to 10, then in fives, then whole hours. */
function spoken(minutes: number): number {
  if (minutes <= 10) return Math.max(1, Math.round(minutes));
  return minutes < 57.5 ? Math.round(minutes / 5) * 5 : Math.max(1, Math.round(minutes / 60)) * 60;
}

/**
 * How long a move's files still take, only from what the other computer confirmed to hold. Nothing
 * is said before there is enough to measure, while nothing arrives, or after this computer slept.
 * Once everything known is there nobody knows how much changed meanwhile, so the last word stays
 * for a moment, and a last minute is said only once.
 */
export class TimeLeft {
  /** Each time more was confirmed. */
  #confirmed: { readonly at: number; readonly held: number }[] = [];
  #held: number | null = null;
  #lookedAt = 0;
  #said: number | undefined;
  /** The last minute was said: what still arrives are changes made meanwhile, soon over. */
  #ending = false;

  /** The minutes to say now; undefined while there are none to say. */
  minutes(
    now: number,
    progress: { readonly held: number; readonly total: number } | null,
  ): number | undefined {
    const gap = now - this.#lookedAt;
    this.#lookedAt = now;
    // Less than where the measuring began: it started over. A file that went away takes only its own.
    if (!progress || gap < 0 || gap > asleepMs || progress.held < (this.#confirmed[0]?.held ?? 0)) {
      this.#confirmed = [];
      this.#ending = false;
    }
    if (progress && this.#held !== null && progress.held > this.#held) {
      // Where files went away, what was confirmed above this says nothing of the speed any more.
      while (this.#confirmed.length > 0 && this.#confirmed.at(-1)!.held >= progress.held)
        this.#confirmed.pop();
      this.#confirmed.push({ at: now, held: progress.held });
    }
    this.#held = progress?.held ?? null;
    while (this.#confirmed.length > 2 && now - this.#confirmed[0]!.at > windowMs)
      this.#confirmed.shift();
    const first = this.#confirmed[0];
    const last = this.#confirmed.at(-1);
    if (!progress || !first || !last) return (this.#said = undefined);
    const gaps = this.#confirmed.slice(1).map(({ at }, index) => at - this.#confirmed[index]!.at);
    // Far longer without a word than before: it stalls, and what comes after is measured anew.
    if (now - last.at > (gaps.length ? Math.max(measuredForMs, 2 * Math.max(...gaps)) : windowMs))
      this.#confirmed = [];
    if (this.#confirmed.length < 2 || last.at - first.at < measuredForMs)
      return (this.#said = undefined);
    if (progress.held >= progress.total)
      return now - last.at < measuredForMs ? this.#said : (this.#said = undefined);
    const perMs = (last.held - first.held) / (last.at - first.at);
    const left = Math.max(0, (progress.total - last.held) / perMs - (now - last.at)) / 60_000;
    // Said until it is clearly another one, or it would jump to and fro.
    if (this.#said !== undefined && left > this.#said * 0.8 && left < this.#said * 1.25)
      return this.#said;
    const minutes = spoken(left);
    if (minutes === 1 && this.#ending && this.#said === undefined) return undefined;
    this.#ending = minutes === 1;
    return (this.#said = minutes);
  }
}
