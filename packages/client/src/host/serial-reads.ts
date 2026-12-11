/**
 * The reads of one subject, one at a time. Each kind of read is wanted at most once: wanting one
 * that already waits changes nothing, and wanting one while a read of that kind flies runs it
 * once more when the flight lands. Nothing in flight is aborted for a newer want, so a subject
 * that keeps changing still has its reads land, in the order they started. `close` aborts what
 * flies and drops what waits; a later want starts again.
 *
 * `run` applies its own result, and its own failure, before it settles: by then no other read of
 * the subject has landed, so it may read what is held as the read began.
 */
export class SerialReads<Kind extends string> {
  readonly #run: (kind: Kind, signal: AbortSignal) => Promise<void>;
  readonly #wanted = new Set<Kind>();
  #flying: AbortController | null = null;

  constructor(run: (kind: Kind, signal: AbortSignal) => Promise<void>) {
    this.#run = run;
  }

  want(kind: Kind): void {
    this.#wanted.add(kind);
    this.#next();
  }

  close(): void {
    this.#flying?.abort();
    this.#flying = null;
    this.#wanted.clear();
  }

  #next(): void {
    if (this.#flying) return;
    const [kind] = this.#wanted;
    if (kind === undefined) return;
    this.#wanted.delete(kind);
    const controller = new AbortController();
    this.#flying = controller;
    const landed = () => {
      if (this.#flying !== controller) return;
      this.#flying = null;
      this.#next();
    };
    void this.#run(kind, controller.signal).then(landed, landed);
  }
}
