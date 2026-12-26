import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { allNativeMacTasks, nativeMacMatrix } from "./ci-changes.mjs";

// A timeout catches a hang, not a slow runner: a job cut at 1.2 times its usual runtime
// once failed main CI and blocked a release. Refresh the recorded times with
// `pnpm exec tsx scripts/ci-timeouts.ts`; `runs: 0` marks a new job's estimate.
const recorded = JSON.parse(readFileSync(".github/scripts/ci-job-durations.json", "utf8"));
const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
const native = JSON.parse(readFileSync(".github/scripts/ci-native-mac.json", "utf8"));
const limits = [
  ...Object.entries(workflow.jobs)
    .filter(([name]) => name !== "native-mac")
    .map(([name, job]) => [name, job["timeout-minutes"]]),
  ...native.tasks.map(({ task, timeout }) => [`native-mac (${task})`, timeout]),
  // Tasks that share a machine: as a full run groups them, and every smaller group recorded.
  ...new Map(
    [
      ...nativeMacMatrix(allNativeMacTasks),
      ...Object.keys(recorded).flatMap((name) => {
        const [, tasks] = /^native-mac \((.+)\)$/u.exec(name) ?? [];
        return tasks ? nativeMacMatrix(tasks.split(", ")) : [];
      }),
    ].map(({ tasks, timeout }) => [`native-mac (${tasks.join(", ")})`, timeout]),
  ),
];

test("every CI job's time limit is at least twice its recorded p95", () => {
  for (const [name, limit] of limits) {
    assert.ok(Number.isInteger(limit), `${name} needs a numeric timeout-minutes`);
    const entry = recorded[name];
    assert.ok(entry, `${name} has no recorded duration`);
    assert.ok(limit >= 2 * entry.p95, `${name}: ${limit} min < 2 × p95 ${entry.p95} min`);
  }
});
test("every job of every workflow has a time limit", () => {
  // Without one, a job that hangs holds its machine, and what waits behind it, for six hours.
  const unlimited = readdirSync(".github/workflows")
    .filter((file) => /\.ya?ml$/u.test(file))
    .flatMap((file) =>
      Object.entries(parse(readFileSync(`.github/workflows/${file}`, "utf8")).jobs)
        .filter(([, job]) => !job.uses && !job["timeout-minutes"])
        .map(([name]) => `${file}: ${name}`),
    );
  assert.deepEqual(unlimited, []);
});
test("the native-mac job takes its time limit from its task", () => {
  assert.equal(workflow.jobs["native-mac"]["timeout-minutes"], "${{ matrix.timeout }}");
});
test("the integration launcher stops a hung shard before its job's time limit", async () => {
  // So a hang ends with the launcher naming the files still running, not with GitHub
  // cancelling the job. Setup before the suite took about two minutes on hosted runners.
  const { integrationBudgetMs } = await import("./ci-sharding.mjs");
  const durations = JSON.parse(
    readFileSync(".github/scripts/ci-durations.json", "utf8"),
  ).integration;
  const count = JSON.parse(readFileSync(".github/scripts/ci-shards.json", "utf8")).integration;
  const limit = workflow.jobs.integration["timeout-minutes"] * 60_000;
  for (let index = 1; index <= count; index++) {
    const budget = integrationBudgetMs(Object.keys(durations), durations, {
      shard: { index, count },
      ci: true,
    });
    assert.ok(budget + 3 * 60_000 <= limit, `shard ${index}: ${budget} ms + 3 min > ${limit} ms`);
  }
});
