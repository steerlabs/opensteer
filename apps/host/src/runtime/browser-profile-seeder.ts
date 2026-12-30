import { isHomeWorkWaiting } from "@opensteer/database";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";

type Outcome = "settled" | "waiting";

interface BrowserProfileSeederOptions {
  readonly seed: (name: string) => Promise<Outcome>;
  readonly onError: (error: unknown) => void;
}

/** A Home's profile history outlives this process, including after a move or deletion. */
export class BrowserProfileSeeder {
  readonly #name: string;
  readonly #options: BrowserProfileSeederOptions;
  readonly #drain: DeadlineDrain;
  #settled = false;

  static forHome(
    name: string | undefined,
    /** Its browser is the hosted browser service's, which brings its own profile. */
    hostedBrowser: boolean,
    options: BrowserProfileSeederOptions,
  ): BrowserProfileSeeder | undefined {
    if (hostedBrowser || !name) return undefined;
    return new BrowserProfileSeeder(name, options);
  }

  constructor(name: string, options: BrowserProfileSeederOptions) {
    this.#name = name;
    this.#options = options;
    this.#drain = new DeadlineDrain({
      drain: async () => ((await this.reconcile()) === "retry" ? retryWithBackoff : null),
      onError: options.onError,
    });
  }

  get settled(): boolean {
    return this.#settled;
  }

  wake(): void {
    if (!this.#settled) this.#drain.wake();
  }

  async idle(): Promise<void> {
    await this.#drain.settled();
  }

  close(): Promise<void> {
    return this.#drain.close();
  }

  async reconcile(): Promise<Outcome | "retry"> {
    if (this.#settled) return "settled";
    try {
      const outcome = await this.#options.seed(this.#name);
      this.#settled = outcome === "settled";
      return outcome;
    } catch (error) {
      if (isHomeWorkWaiting(error)) return "waiting";
      this.#options.onError(error);
      return "retry";
    }
  }
}
