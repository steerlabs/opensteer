import { isLoopbackHostname } from "@opensteer/core";

const maximumPerAddress = 8;
const maximumTotal = 128;

/**
 * Connections that have not proved who they are yet. Each address has its own share, all of them
 * together are bounded, and this computer's own connections wait for nobody else's.
 */
export class PendingConnections {
  readonly #byAddress = new Map<string, number>();
  #total = 0;

  /** Takes a place for `address` and returns how to give it back; null when it may have no more. */
  acquire(address: string): (() => void) | null {
    const pending = this.#byAddress.get(address) ?? 0;
    if (
      pending >= maximumPerAddress ||
      (this.#total >= maximumTotal && !isLoopbackHostname(address))
    )
      return null;
    this.#byAddress.set(address, pending + 1);
    this.#total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#total -= 1;
      const left = this.#byAddress.get(address)! - 1;
      if (left === 0) this.#byAddress.delete(address);
      else this.#byAddress.set(address, left);
    };
  }
}
