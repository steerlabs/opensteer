/** Startup allowance in ms that scripts/ci-durations.ts adds to each recorded duration. */
export const startupAllowance = { tests: 1_500, integration: 5_500 };

/**
 * Weight in ms for a file without a recorded duration. Integration files take 42 s on average:
 * weighed as a short one, a new file starts last, alone, and adds nothing to its shard's bound.
 */
export const unknownDuration = { tests: 1_500, integration: 42_000 };

// Parity builds plugins and enrolls computers in one setup hook. Keep it away
// from long-running suites that can occupy the other workers for the whole hook.
export const integrationContention = {
  files: ["apps/host/src/commands/tool-parity.integration.test.ts"],
  maxCompanionDuration: 30_000,
};

/**
 * Integration files whose tight timing bounds starve beside three other busy workers on a
 * 4-vCPU runner (#788, #789). Their shard starts them after its other files, as its workers
 * drain. A run-last file's whole duration is its shard's tail, so each is a short slice
 * split from its suite.
 */
export const integrationRunLast = [
  "tests/connection-shown-sweep.integration.test.ts",
  "tests/connection-shown-sweep-approvals.integration.test.ts",
];

/** The order a shard starts its files in (scripts/ci-sequencer.ts): run-last files after the rest, slowest first. */
export function shardOrder(files, durations, unknownDuration, runLast = []) {
  const last = new Set(runLast);
  const weight = (file) => durations[file] ?? unknownDuration;
  return [...files].sort(
    (a, b) =>
      Number(last.has(a)) - Number(last.has(b)) ||
      weight(b) - weight(a) ||
      a.localeCompare(b, "en"),
  );
}

/** vitest.integration.config.ts `maxWorkers` (tests/test-integration.test.ts holds them equal). */
export const integrationWorkers = 4;

/** A shard's predicted wall time: each of `workers` takes the next file in `shardOrder` when free. */
export function shardWallMs(files, durations, workers, unknownDuration, runLast = []) {
  const busy = Array(workers).fill(0);
  for (const file of shardOrder(files, durations, unknownDuration, runLast)) {
    const index = busy.indexOf(Math.min(...busy));
    busy[index] += durations[file] ?? unknownDuration;
  }
  return Math.max(...busy);
}

/**
 * How long `pnpm test:integration` lets Vitest run (scripts/test-integration.ts) before it stops
 * the process group and names the files still running: the planned files' predicted wall time,
 * twice over in CI, three times on a developer's machine, and two minutes for Vitest's startup,
 * global setup and teardown. It catches a hang, not a slow machine: one shard's same files took
 * 428 s on one hosted runner and 688 s on another, and at half again the predicted time the
 * bound stopped 20 shards in December of which none had hung or failed a test. `workers` is how many files
 * Vitest runs at once: vitest.integration.config.ts's four unless the caller asked for fewer.
 * @param {{ shard?: { index: number, count: number }, ci?: boolean, workers?: number }} [options]
 */
export function integrationBudgetMs(files, durations, options = {}) {
  const { shard, ci = false, workers = integrationWorkers } = options;
  const planned = shard
    ? assignShards(
        files,
        durations,
        shard.count,
        unknownDuration.integration,
        integrationContention,
      )[shard.index - 1]
    : files;
  const predicted = shardWallMs(
    planned,
    durations,
    workers,
    unknownDuration.integration,
    integrationRunLast,
  );
  return Math.round(predicted * (ci ? 2 : 3)) + 120_000;
}

/** Longest-processing-time first; stable ties make independently computed shards agree. */
export function assignShards(files, durations, count, unknownDuration, contention) {
  if (!Number.isInteger(count) || count < 1 || new Set(files).size !== files.length)
    throw new Error("Invalid shard input");
  const weighted = files.map((file) => {
    // Nothing starts after a run-last file, so its shard's other workers stand idle beside it.
    const workers = integrationRunLast.includes(file) ? integrationWorkers : 1;
    const duration = (durations[file] ?? unknownDuration) * workers;
    if (!Number.isFinite(duration) || duration < 0) throw new Error(`Invalid duration: ${file}`);
    return { file, duration };
  });
  weighted.sort((a, b) => b.duration - a.duration || a.file.localeCompare(b.file, "en"));
  const shards = Array.from({ length: count }, () => []);
  const totals = Array(count).fill(0);
  const reserved = new Set(count > 1 ? contention?.files : []);
  const limit = contention?.maxCompanionDuration ?? Infinity;
  const separate = weighted.some(({ file }) => reserved.has(file));
  const place = ({ file, duration }, index) => {
    shards[index].push(file);
    totals[index] += duration;
  };
  for (const entry of weighted.filter(({ file }) => reserved.has(file))) place(entry, 0);
  for (const entry of weighted.filter(({ file }) => !reserved.has(file))) {
    const candidates = totals.map((total, index) =>
      separate && index === 0 && (durations[entry.file] === undefined || entry.duration > limit)
        ? Infinity
        : total,
    );
    const index = candidates.indexOf(Math.min(...candidates));
    place(entry, index);
  }
  return shards;
}

/** The browser job's three parts, and its shards: the web app's journeys are most of its work. */
export const browserParts = ["chromium", "extension", "web"];
export const browserShards = ({ chromium, extension, web }) =>
  web ? 4 : chromium ? 2 : extension ? 1 : 0;
