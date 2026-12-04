import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import {
  assignShards,
  integrationContention,
  unknownDuration,
} from "../.github/scripts/ci-sharding.mjs";

const durations = JSON.parse(
  readFileSync(new URL("../.github/scripts/ci-durations.json", import.meta.url), "utf8"),
) as Record<"tests" | "integration", Record<string, number>>;

// Suites whose tight per-call latency bounds (sub-second click-timeout overhead and 1.5 s
// wake-setup assertions across 81 Chromium pool launches) starve when scheduled at t=0 beside
// three other full integration workers on a 4-vCPU runner. Keeping their real weight in
// assignShards preserves shard balance while sorting them last lets peer workers drain first.
const integrationRunLast = new Set(["tests/browser-pool-direct-work.integration.test.ts"]);

export default class CiSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const lane = process.env.CI_LANE;
    if (lane !== "tests" && lane !== "integration") return super.sort(files);
    const key = (file: TestSpecification) => relative(this.ctx.config.root, file.moduleId);
    const weight = (file: TestSpecification) => durations[lane][key(file)] ?? unknownDuration[lane];
    const runLast = (file: TestSpecification) =>
      lane === "integration" && integrationRunLast.has(key(file)) ? 1 : 0;
    return [...files].sort(
      (a, b) =>
        runLast(a) - runLast(b) || weight(b) - weight(a) || a.moduleId.localeCompare(b.moduleId),
    );
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const lane = process.env.CI_LANE;
    if (lane !== "tests" && lane !== "integration") return super.shard(files);
    const shard = this.ctx.config.shard;
    if (!shard) throw new Error("Missing shard configuration");
    const paths = files.map((file) => relative(this.ctx.config.root, file.moduleId));
    const selected = new Set<string>(
      assignShards(
        paths,
        durations[lane],
        shard.count,
        unknownDuration[lane],
        lane === "integration" ? integrationContention : undefined,
      )[shard.index - 1],
    );
    return files.filter((file) => selected.has(relative(this.ctx.config.root, file.moduleId)));
  }
}
