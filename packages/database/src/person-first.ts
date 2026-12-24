import { AsyncLocalStorage } from "node:async_hooks";

const waits = new AsyncLocalStorage<boolean>();

/**
 * Work done inside goes first where writes wait for their turn (`inLine`): the person is looking
 * at the screen for it. With `false` it is work nobody waits for, whoever started it.
 */
export function personFirst<T>(personWaits: boolean, action: () => T): T {
  return waits.run(personWaits, action);
}

export function aPersonWaits(): boolean {
  return waits.getStore() === true;
}
