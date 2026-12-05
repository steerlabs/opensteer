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

// Suites whose tight per-test budgets (browser-pool-direct-work-bounds's sub-second click-timeout
// overhead & 1.5 s wake-setup bounds, and connection-shown-sweep's 1,911-call MCP sweep under the
// 30 s test budget) starve when scheduled beside three other full integration workers on a 4-vCPU
// runner. Keeping their real weights in assignShards preserves shard balance while sorting these
// small latency-sensitive slices last lets peer workers drain first without creating a long tail.
export const integrationRunLast = new Set([
  "tests/browser-pool-direct-work-bounds.integration.test.ts",
  "tests/connection-shown-sweep.integration.test.ts",
]);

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
