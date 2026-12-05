/**
 * Every web journey (`scripts/<name>-journey.ts`), in one place. Each runs the production web
 * build against the mock Host in headless Chromium. `pnpm test:journeys` (run-journeys.ts) is the
 * one way they run: all of them, or one shard. CI's browser-journeys job runs every shard, and
 * Check fails unless together they ran every journey listed here, so a journey that stops
 * holding fails a check instead of rotting unseen. `journeys.test.ts` fails when a journey file
 * is in neither list.
 */

import { webJourneys, type WebJourney } from "./journeys-data.mjs";

export { webJourneys, type WebJourney };

/** Journeys that `pnpm test:journeys` does not run, each with why and where it runs instead. */
export const journeysRunElsewhere: Readonly<Record<string, string>> = {
  "remote-editing":
    "Drives Chromium, Firefox and WebKit; CI installs only Chromium. Run it by hand with `tsx scripts/remote-editing-journey.ts` where all three are installed.",
};

/**
 * Shard `index` (1-based) of `count`: the longest journeys first, each to the shard with the
 * least time so far, so every journey is in exactly one shard and the shards take about as long.
 */
export function journeyShard(
  journeys: readonly WebJourney[],
  index: number,
  count: number,
): readonly WebJourney[] {
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    !Number.isInteger(index) ||
    index < 1 ||
    index > count
  )
    throw new Error(`No shard ${index} of ${count}.`);
  const shards = Array.from({ length: count }, () => ({
    seconds: 0,
    journeys: [] as WebJourney[],
  }));
  const longestFirst = [...journeys].sort(
    (a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name),
  );
  for (const journey of longestFirst) {
    const least = shards.reduce((best, shard) => (shard.seconds < best.seconds ? shard : best));
    least.journeys.push(journey);
    least.seconds += journey.seconds;
  }
  return shards[index - 1]!.journeys.sort((a, b) => a.name.localeCompare(b.name));
}
