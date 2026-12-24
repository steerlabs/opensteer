import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assignShards,
  integrationBudgetMs,
  integrationContention,
  integrationRunLast,
  shardOrder,
  shardWallMs,
  unknownDuration,
} from "./ci-sharding.mjs";

test("duration balancing is deterministic, exhaustive and disjoint for new files", () => {
  const files = ["a", "b", "c", "d", "new"];
  const durations = { a: 100, b: 60, c: 40, d: 20 };
  const shards = assignShards(files, durations, 2, 10);
  assert.deepEqual(shards, assignShards([...files].reverse(), durations, 2, 10));
  assert.deepEqual(shards.flat().sort(), files.sort());
  assert.deepEqual(shards, [
    ["a", "d"],
    ["b", "c", "new"],
  ]);
});

test("invalid shard configuration and duplicate files fail", () => {
  assert.throws(() => assignShards(["a", "a"], {}, 2, 1));
  assert.throws(() => assignShards(["a"], {}, 0, 1));
  assert.throws(() => assignShards(["a"], { a: -1 }, 1, 1));
});

test("integration bulk seed and partner setup stay apart from contention-heavy suites", () => {
  const durations = JSON.parse(
    readFileSync(new URL("./ci-durations.json", import.meta.url)),
  ).integration;
  const files = Object.keys(durations);
  const shards = assignShards(
    files,
    durations,
    6,
    unknownDuration.integration,
    integrationContention,
  );
  assert.deepEqual(
    shards,
    assignShards(
      [...files].reverse(),
      durations,
      6,
      unknownDuration.integration,
      integrationContention,
    ),
  );
  assert.deepEqual(shards.flat().sort(), files.sort());
  for (const file of integrationContention.files) {
    const shard = shards.find((files) => files.includes(file));
    assert.ok(shard, `Missing ${file}`);
    assert.ok(
      shard.every(
        (file) =>
          integrationContention.files.includes(file) ||
          durations[file] <= integrationContention.maxCompanionDuration,
      ),
    );
  }
  const totals = shards.map((files) => files.reduce((sum, file) => sum + durations[file], 0));
  assert.ok(Math.max(...totals) < (totals.reduce((sum, total) => sum + total, 0) / 6) * 1.03);
});

test("contention separation handles focused selections and a single runner without losing files", () => {
  // Two bulk suites that must not share a runner with long companions.
  const contention = { files: ["bulk-a", "bulk-b"], maxCompanionDuration: 30_000 };
  const files = [...contention.files, "browser", "migration", "new"];
  const durations = { browser: 60_000, migration: 40_000 };
  const shards = assignShards(files, durations, 2, 1, contention);
  assert.deepEqual(shards.flat().sort(), [...files].sort());
  assert.ok(shards[0].every((file) => !["browser", "migration"].includes(file)));
  assert.ok(!shards[0].includes("new"));
  assert.ok(shards[1].every((file) => !contention.files.includes(file)));
  assert.deepEqual(
    assignShards(files, durations, 1, 1, contention),
    assignShards(files, durations, 1, 1),
  );
  const ordinary = ["browser", "migration", "new"];
  assert.deepEqual(
    assignShards(ordinary, durations, 2, 1, contention),
    assignShards(ordinary, durations, 2, 1),
  );
});

test("a shard starts run-last files after the rest, and its wall time follows that order", () => {
  const durations = { a: 50, b: 30, late: 40, c: 20 };
  assert.deepEqual(shardOrder(["c", "late", "a", "b", "new"], durations, 10, ["late"]), [
    "a",
    "b",
    "c",
    "new",
    "late",
  ]);
  // Two workers: a, new | b, c, late (late starts at 50, when the second worker frees).
  assert.equal(shardWallMs(["c", "late", "a", "b", "new"], durations, 2, 10, ["late"]), 90);
  assert.equal(shardWallMs(["c", "late", "a", "b", "new"], durations, 2, 10), 80);
});

test("a new integration file starts before the short ones and counts toward its shard's bound", () => {
  const durations = { long: 100_000, short: 10_000 };
  const files = ["short", "new", "long"];
  assert.deepEqual(shardOrder(files, durations, unknownDuration.integration), [
    "long",
    "new",
    "short",
  ]);
  const bound = (planned) => integrationBudgetMs(planned, durations, { ci: true, workers: 1 });
  assert.equal(bound(files) - bound(["short", "long"]), unknownDuration.integration * 1.5);
});

test("no integration shard is held up by one long file or a long run-last tail", () => {
  // A file runs on one worker, so one longer than an even share of a shard's four workers
  // is a floor the slowest shard cannot go below: split it along its describe groups.
  const durations = JSON.parse(
    readFileSync(new URL("./ci-durations.json", import.meta.url)),
  ).integration;
  const files = Object.keys(durations);
  const shards = JSON.parse(readFileSync(new URL("./ci-shards.json", import.meta.url))).integration;
  const total = files.reduce((sum, file) => sum + durations[file], 0);
  const ideal = total / shards / 4;
  for (const file of files)
    assert.ok(durations[file] <= ideal, `${file} takes ${durations[file]} ms, over ${ideal} ms`);
  for (const file of integrationRunLast) assert.ok(file in durations, `${file} is not recorded`);
  const slowest = Math.max(
    ...assignShards(
      files,
      durations,
      shards,
      unknownDuration.integration,
      integrationContention,
    ).map((shard) =>
      shardWallMs(shard, durations, 4, unknownDuration.integration, integrationRunLast),
    ),
  );
  assert.ok(slowest <= ideal * 1.05, `slowest shard ${slowest} ms, ideal ${ideal} ms`);
});
