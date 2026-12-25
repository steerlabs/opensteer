/**
 * Renews .github/scripts/ci-durations.json, from which CI balances its shards, with the times
 * the newest green CI runs logged for each test file: `pnpm exec tsx scripts/ci-durations.ts`.
 * A file keeps the median of its runs, for hosted machines differ by more than half in speed
 * and all files of a shard share one; a file none of them ran keeps the time it had.
 */
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { startupAllowance as startup } from "../.github/scripts/ci-sharding.mjs";

type Lane = keyof typeof startup;

const wanted = 10;
if (process.argv.length > 2) {
  console.log(`Usage: pnpm exec tsx scripts/ci-durations.ts

Renews .github/scripts/ci-durations.json from the logs of the ${wanted} newest green CI runs that
ran every integration shard. Needs the GitHub CLI signed in; reads only.`);
  process.exit(process.argv.some((argument) => /^(?:-h|--help)$/u.test(argument)) ? 0 : 1);
}

const root = resolve(import.meta.dirname, "..");
const file = resolve(root, ".github/scripts/ci-durations.json");
const recorded = z
  .object({
    tests: z.record(z.string(), z.number()),
    integration: z.record(z.string(), z.number()),
  })
  .parse(JSON.parse(readFileSync(file, "utf8")));
const everyShard = z
  .object({ integration: z.number() })
  .parse(JSON.parse(readFileSync(resolve(root, ".github/scripts/ci-shards.json"), "utf8")));
const tracked = new Set(
  execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0"),
);
const run = promisify(execFile);
const github = async (path: string) =>
  (
    await run("gh", ["api", `repos/steerlabs/opensteer/actions/${path}`], {
      maxBuffer: 64 * 1_024 * 1_024,
    })
  ).stdout;

type Shard = { readonly id: number; readonly lane: Lane };
const shardsOf = async ({ id }: { readonly id: number }): Promise<readonly Shard[]> => {
  const listed = z
    .object({
      jobs: z.array(z.object({ id: z.number(), name: z.string(), conclusion: z.string() })),
    })
    .parse(JSON.parse(await github(`runs/${id}/jobs?per_page=100`)));
  return listed.jobs.flatMap(({ conclusion, id: job, name }) => {
    const lane = /^(tests|integration) \(\d+\)$/u.exec(name)?.[1] as Lane | undefined;
    return lane && conclusion === "success" ? [{ id: job, lane }] : [];
  });
};

const jobs: Shard[] = [];
let used = 0;
let searched = 0;
// Most runs take only the tests their change reaches: the ones that ran them all can lie far back.
for (let page = 1; used < wanted; page += 1) {
  const { workflow_runs: runs } = z
    .object({ workflow_runs: z.array(z.object({ id: z.number() })) })
    .parse(
      JSON.parse(await github(`workflows/ci.yml/runs?status=success&per_page=100&page=${page}`)),
    );
  if (!runs.length)
    throw new Error(
      `Found ${used} runs with every integration shard and need ${wanted}: GitHub lists no more than these ${searched} green runs.`,
    );
  for (let next = 0; next < runs.length && used < wanted; next += 10)
    for (const shards of await Promise.all(runs.slice(next, next + 10).map(shardsOf))) {
      if (used === wanted) break;
      searched += 1;
      if (shards.filter(({ lane }) => lane === "integration").length < everyShard.integration)
        continue;
      used += 1;
      jobs.push(...shards);
    }
}

const measured: Record<Lane, Map<string, number[]>> = { tests: new Map(), integration: new Map() };
const read = async ({ id, lane }: Shard) => {
  // Vitest's line for a finished file: ` ✓ path (12 tests | 1 skipped) 3456ms`.
  const log = stripVTControlCharacters(await github(`jobs/${id}/logs`));
  const files = [...log.matchAll(/ [✓❯] (\S+\.test\.tsx?) \([^)]*\)\s+(\d+)ms/gu)];
  if (!files.length) throw new Error(`The log of job ${id} names no test file.`);
  for (const [, path, time] of files) {
    if (!tracked.has(path!)) continue;
    const times = measured[lane].get(path!) ?? [];
    measured[lane].set(path!, [...times, Number(time)]);
  }
};
for (let next = 0; next < jobs.length; next += 10)
  await Promise.all(jobs.slice(next, next + 10).map(read));

const median = (values: readonly number[]) => {
  const sorted = values.toSorted((left, right) => left - right);
  return (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2;
};
const lanes = Object.keys(startup) as Lane[];
const renewed = lanes.map((lane) => {
  const times = {
    ...Object.fromEntries(Object.entries(recorded[lane]).filter(([path]) => tracked.has(path))),
    ...Object.fromEntries(
      [...measured[lane]].map(([path, values]) => [
        path,
        Math.round(median(values)) + startup[lane],
      ]),
    ),
  };
  return [
    lane,
    Object.fromEntries(
      Object.entries(times).sort(([left], [right]) => left.localeCompare(right, "en")),
    ),
  ];
});
writeFileSync(file, `${JSON.stringify(Object.fromEntries(renewed), null, 2)}\n`);
for (const lane of lanes)
  console.info(
    `${lane}: ${measured[lane].size} files timed over ${used} runs, found among the newest ${searched} green ones.`,
  );
