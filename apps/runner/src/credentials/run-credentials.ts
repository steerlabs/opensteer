import type { RefreshedRunCredentials } from "../runtime/runtime.js";

/** Read the current Run capability at each call so a refresh takes effect everywhere. */
export class RunCredentials {
  #run: string;

  constructor(runToken: string) {
    this.#run = runToken;
  }

  get run(): string {
    return this.#run;
  }

  replace(fresh: NonNullable<RefreshedRunCredentials>): void {
    this.#run = fresh.run;
  }
}
