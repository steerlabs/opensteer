import { allNativeMacTasks, lanes } from "./ci-changes.mjs";
import { reusableLanes } from "./ci-reuse.mjs";
const events = new Set(["pull_request", "push", "schedule", "workflow_dispatch"]);

/**
 * Dependency-free reader for the job metadata `scripts/ci-check.ts` needs from
 * `.github/workflows/ci.yml`: each job's numeric `timeout-minutes` and static
 * `strategy.matrix.shard` list. Verified against full YAML parsing in `ci-check.test.mjs`.
 */
export function parseCiWorkflow(text) {
  const jobs = {};
  let inJobs = false;
  let jobName;
  let inStrategy = false;
  let inMatrix = false;
  let inShardBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (indent === 0) {
      inJobs = trimmed === "jobs:";
      jobName = undefined;
      inStrategy = inMatrix = inShardBlock = false;
      continue;
    }
    if (!inJobs) continue;
    if (indent === 2 && trimmed.endsWith(":")) {
      jobName = trimmed.slice(0, -1).trim();
      jobs[jobName] = {};
      inStrategy = inMatrix = inShardBlock = false;
      continue;
    }
    if (!jobName) continue;
    if (indent === 4) {
      inShardBlock = false;
      inMatrix = false;
      inStrategy = trimmed === "strategy:";
      const timeout = /^timeout-minutes:\s*(\d+)$/.exec(trimmed);
      if (timeout) jobs[jobName]["timeout-minutes"] = Number(timeout[1]);
      continue;
    }
    if (inStrategy && indent === 6) {
      inShardBlock = false;
      inMatrix = trimmed === "matrix:";
      continue;
    }
    if (inMatrix && indent === 8) {
      const inline = /^shard:\s*\[([^\]]*)\]$/.exec(trimmed);
      if (inline) {
        const items = inline[1]
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => (/^\d+$/.test(item) ? Number(item) : item));
        jobs[jobName].strategy = { matrix: { shard: items } };
        inShardBlock = false;
      } else if (trimmed === "shard:") {
        jobs[jobName].strategy = { matrix: { shard: [] } };
        inShardBlock = true;
      } else {
        inShardBlock = false;
      }
      continue;
    }
    if (inShardBlock && indent >= 10 && trimmed.startsWith("- ")) {
      const value = trimmed.slice(2).trim();
      jobs[jobName].strategy.matrix.shard.push(/^\d+$/.test(value) ? Number(value) : value);
    }
  }
  return { jobs };
}
/**
 * GitHub reports a job that hit its `timeout-minutes` only as cancelled. A cancelled job
 * that ran to within 15 seconds of its limit timed out.
 */
export function timedOutLanes(jobs, limits) {
  const lanes = new Map();
  for (const job of jobs) {
    if (job.conclusion !== "cancelled" || !job.started_at || !job.completed_at) continue;
    const lane = job.name.replace(/ \(.*\)$/, "");
    const limit = limits[job.name] ?? limits[lane];
    const ran = (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 60_000;
    if (limit && ran >= limit - 0.25)
      lanes.set(lane, `${job.name} exceeded its ${limit}-minute time limit`);
  }
  return lanes;
}
/** `ignore` names lanes whose results do not count; their planning rules still apply. */
export function validateResults(
  plan,
  needs,
  event,
  sha,
  { timedOut = new Map(), ignore = new Set() } = {},
) {
  if (!events.has(event)) throw new Error(`Unknown CI event: ${event}`);
  if (needs.changes?.result !== "success" || plan?.version !== 2 || plan.detectionError === true)
    throw new Error("Change detection failed");
  const tasks = plan.nativeMac;
  let matrix;
  try {
    matrix = JSON.parse(needs.changes.outputs?.["native-mac-tasks"] ?? "");
  } catch {
    throw new Error("Missing/invalid plan output: native-mac-tasks");
  }
  if (
    !Array.isArray(tasks) ||
    !Array.isArray(matrix) ||
    JSON.stringify(matrix.map((entry) => entry?.task)) !== JSON.stringify(tasks) ||
    plan.lanes?.["native-mac"] !== tasks.length > 0
  )
    throw new Error("Missing/invalid plan output: native-mac-tasks");
  // Only a scheduled run may find nothing new on main since its last full run.
  const unchanged = plan.unchangedSince !== undefined;
  if (
    unchanged &&
    (event !== "schedule" ||
      plan.unchangedSince !== sha ||
      tasks.length ||
      !plan.lanes.lint ||
      Object.entries(plan.lanes).some(([lane, selected]) => lane !== "lint" && selected))
  )
    throw new Error("Only a scheduled run on an unchanged main may run just lint");
  // The scheduled and manual runs back up the per-change selection of PRs and main.
  const full = !unchanged && (event === "schedule" || event === "workflow_dispatch");
  if (full && tasks.length !== allNativeMacTasks.length)
    throw new Error("Scheduled/manual runs forbid skipping native-mac tasks");
  if (full && !(plan.whole?.tests === true && plan.whole?.integration === true))
    throw new Error("Scheduled/manual runs forbid partial suites");
  for (const lane of ["tests", "integration"]) {
    const files = plan.files?.[lane];
    const count = plan.shards?.[lane];
    let shards;
    try {
      shards = JSON.parse(needs.changes.outputs?.[`${lane}-shards`] ?? "");
    } catch {
      throw new Error(`Missing/invalid plan output: ${lane}-shards`);
    }
    if (
      !Array.isArray(files) ||
      !Number.isInteger(count) ||
      JSON.stringify(shards) !== JSON.stringify(Array.from({ length: count }, (_, i) => i + 1)) ||
      plan.lanes?.[lane] !== files.length > 0 ||
      count > 0 !== files.length > 0
    )
      throw new Error(`Missing/invalid plan output: ${lane}-shards`);
  }
  // ci-check.ts then asks GitHub whether the reused run still vouches for this commit.
  const reused = plan.reused;
  if (
    reused !== undefined &&
    (event !== "push" ||
      plan.full !== false ||
      !Array.isArray(reused?.lanes) ||
      !reused.lanes.length ||
      reused.lanes.some((lane) => !reusableLanes.includes(lane) || plan.lanes?.[lane] !== false))
  )
    throw new Error("Only a main push may reuse a pull request run, and only its tree's lanes");
  const failures = [];
  for (const lane of lanes) {
    const flag = plan.lanes?.[lane];
    const output = needs.changes.outputs?.[lane];
    if (typeof flag !== "boolean" || output !== String(flag))
      throw new Error(`Missing/invalid plan output: ${lane}`);
    if (lane === "lint" && !flag) throw new Error("Lint must run");
    if (!flag && full) throw new Error("Scheduled/manual runs forbid skips");
    if (ignore.has(lane)) continue;
    const result = needs[lane]?.result;
    if (result !== "success" && !(flag === false && result === "skipped"))
      failures.push(
        timedOut.get(lane) ??
          (result === "cancelled"
            ? `${lane} was cancelled before it finished`
            : `${lane}: ${result}`),
      );
  }
  if (failures.length) throw new Error(failures.join("; "));
}
