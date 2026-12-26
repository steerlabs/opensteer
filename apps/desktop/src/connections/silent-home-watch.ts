/** A little longer than the account waits for a main computer before another may go on without it. */
const firstLookMilliseconds = 63 * 60_000;
const nextLookMilliseconds = 5 * 60_000;

export interface SilentHomeWatchOptions {
  /** The account signed in now, as one word; null when none is. */
  account(): string | null;
  /** Whether this Mac still has a Home of that Opensteer from before it moved away. */
  kept(deploymentId: string): Promise<boolean>;
  /** Reads the account's list, and whether what it names answers. */
  look(): Promise<void>;
  readonly setTimer?: (run: () => void, milliseconds: number) => () => void;
}

/**
 * An open window that lost its Opensteer keeps asking that Opensteer, never the account. On a Mac
 * that kept a Home when Opensteer moved away, this has the account's list read once the other
 * computer has been silent for as long as the account waits, and now and then from there on, so
 * that going on from what this Mac kept is offered in that window by itself.
 *
 * It asks only for the account that Opensteer was open with: signed out, or signed in as another
 * one, it ends.
 */
export class SilentHomeWatch {
  /** The live connections of every window, by Opensteer. */
  readonly #open = new Map<string, { readonly account: string; readonly ids: Set<string> }>();
  /** The look each one waits for or is making. Whatever comes after replaces or removes it. */
  readonly #looks = new Map<string, { cancel: () => void }>();
  #disposed = false;

  readonly #options: SilentHomeWatchOptions;

  constructor(options: SilentHomeWatchOptions) {
    this.#options = options;
  }

  observe(event: {
    readonly type: "opened" | "closed";
    readonly connectionId: string;
    readonly deploymentId: string;
  }): void {
    const { connectionId, deploymentId } = event;
    const open = this.#open.get(deploymentId);
    if (event.type === "opened") {
      this.#cancel(deploymentId);
      const account = this.#options.account();
      if (account === null) this.#open.delete(deploymentId);
      else if (open?.account === account) open.ids.add(connectionId);
      else this.#open.set(deploymentId, { account, ids: new Set([connectionId]) });
    } else if (open?.ids.delete(connectionId) && open.ids.size === 0)
      this.#lookIn(deploymentId, open.account, firstLookMilliseconds);
  }

  dispose(): void {
    this.#disposed = true;
    for (const { cancel } of this.#looks.values()) cancel();
    this.#looks.clear();
  }

  #cancel(deploymentId: string): void {
    this.#looks.get(deploymentId)?.cancel();
    this.#looks.delete(deploymentId);
  }

  #lookIn(deploymentId: string, account: string, milliseconds: number): void {
    this.#cancel(deploymentId);
    if (this.#disposed) return;
    const setTimer =
      this.#options.setTimer ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
    const look = { cancel: () => {} };
    this.#looks.set(deploymentId, look);
    look.cancel = setTimer(() => void this.#look(deploymentId, account, look), milliseconds);
  }

  async #look(deploymentId: string, account: string, look: { cancel: () => void }): Promise<void> {
    const current = () =>
      this.#looks.get(deploymentId) === look && this.#options.account() === account;
    const kept = current() && (await this.#options.kept(deploymentId).catch(() => false));
    // A failed read, as without a network, is simply made again.
    if (kept && current()) await this.#options.look().catch(() => undefined);
    if (kept && current()) this.#lookIn(deploymentId, account, nextLookMilliseconds);
    else if (this.#looks.get(deploymentId) === look) this.#looks.delete(deploymentId);
  }
}
