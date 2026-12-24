type Pass = (onError: (error: unknown) => void) => Promise<boolean | void>;

interface BillingPassesOptions {
  readonly urgent: Pass;
  readonly reads: Pass;
  readonly onError: (error: unknown) => void;
  /** Both ran here, start to end, with nothing failing. */
  readonly onClean: () => void;
}

/**
 * The two billing passes of one replica: what somebody waits for, then the reads that only look for
 * a missed event. The next urgent pass is on time however long the reads take. They start after it
 * and not with it, so that billing mostly holds one of the pool's few connections, not two.
 */
export class BillingPasses {
  readonly #options: BillingPassesOptions;
  #urgent: Promise<boolean> | undefined;
  #reads: Promise<boolean> | undefined;
  #closed = false;

  constructor(options: BillingPassesOptions) {
    this.#options = options;
  }

  run(): void {
    if (this.#urgent || this.#closed) return;
    this.#urgent = this.#clean(this.#options.urgent).finally(() => {
      this.#urgent = undefined;
    });
    void this.#urgent.then(async (urgent) => {
      if (this.#closed) return;
      this.#reads ??= this.#clean(this.#options.reads).finally(() => {
        this.#reads = undefined;
      });
      if ((await this.#reads) && urgent) this.#options.onClean();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([this.#urgent, this.#reads]);
  }

  async #clean(pass: Pass): Promise<boolean> {
    let failed = false;
    const onError = (error: unknown) => {
      failed = true;
      this.#options.onError(error);
    };
    // One that did not run here, because another replica was running it, says false.
    const ran = await pass(onError).catch(onError);
    return ran !== false && !failed;
  }
}
