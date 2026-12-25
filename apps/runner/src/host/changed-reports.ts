import { isDeepStrictEqual } from "node:util";

const unchangedReportMs = 60_000;

/**
 * What one connection reported last of each part of Agent home. Every start reads its settings and
 * skills again, and most find what the last one found: a change goes out at once, the same again at
 * most once a minute.
 */
export class ChangedReports {
  readonly #last = new Map<string, { readonly value: unknown; readonly at: number }>();
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  async send(part: string, value: unknown, send: () => Promise<void>): Promise<void> {
    const last = this.#last.get(part);
    const at = this.#now();
    if (last && at - last.at < unchangedReportMs && isDeepStrictEqual(last.value, value)) return;
    const sent = { value, at };
    this.#last.set(part, sent);
    try {
      await send();
    } catch (error) {
      // Not known to have arrived: the next read sends it again.
      if (this.#last.get(part) === sent) this.#last.delete(part);
      throw error;
    }
  }
}
