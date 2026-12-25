/**
 * A link from outside that only opens a page here, where the person decides: an agent's request,
 * or a company to join. The newest of its kind is held until the window can take it.
 */
export class HeldLink<Target> {
  readonly #parse: (url: string) => Target | null;
  readonly #now: () => number;
  #pending: { target: Target; receivedAt: number } | null = null;
  #consumer: ((target: Target) => void) | null = null;
  constructor(parse: (url: string) => Target | null, now: () => number = Date.now) {
    this.#parse = parse;
    this.#now = now;
  }
  get pending() {
    return this.#pending !== null && this.#pending.receivedAt + 10 * 60_000 > this.#now();
  }
  accept(value: string): boolean {
    const target = this.#parse(value);
    if (target === null) return false;
    this.#pending = { target, receivedAt: this.#now() };
    this.#consumer?.(target);
    return true;
  }
  clear(which: (target: Target) => boolean = () => true): void {
    if (this.#pending && which(this.#pending.target)) this.#pending = null;
  }
  attach(consumer: (target: Target) => void): () => void {
    this.#consumer = consumer;
    if (this.pending && this.#pending) consumer(this.#pending.target);
    return () => {
      if (this.#consumer === consumer) this.#consumer = null;
    };
  }
}
