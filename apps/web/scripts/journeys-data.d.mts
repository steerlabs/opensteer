export interface WebJourney {
  /** `scripts/<name>-journey.ts`, run by the package script `test:<name>`. */
  readonly name: string;
  /** Wall time on a Mac, build included; shards are balanced by it. */
  readonly seconds: number;
}

export const webJourneys: readonly WebJourney[];
