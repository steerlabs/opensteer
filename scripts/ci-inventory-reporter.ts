import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { relative, sep } from "node:path";
import type { Reporter, TestModule, TestSpecification } from "vitest/node";

// Inventories name files as Git does, with forward slashes on every OS.
const repositoryPath = (file: string) => relative(process.cwd(), file).split(sep).join("/");

const shellQuote = (value: string) =>
  /^[A-Za-z0-9_./:=+-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/** Exact local command to reproduce failed files for a CI Vitest lane. */
export function localReproCommand(lane: string | undefined, files: readonly string[]): string {
  const quoted = files.map(shellQuote).join(" ");
  switch (lane) {
    case "integration":
      return `OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration -- ${quoted}`;
    case "browser":
      return `pnpm test:browser ${quoted}`;
    case "windows":
      return `pnpm exec vitest run --config vitest.windows.config.ts ${quoted}`;
    case "tests":
    case "darwin":
    default:
      return `pnpm exec vitest run ${quoted}`;
  }
}

export function formatFailureSummary(options: {
  readonly lane: string | undefined;
  readonly shard?: string | number | undefined;
  readonly total?: string | number | undefined;
  readonly failedFiles: readonly string[];
  readonly heading?: string;
}): string {
  const sorted = [...new Set(options.failedFiles)].sort();
  if (!sorted.length) return "";
  const lane = options.lane ?? "tests";
  const shardLabel =
    options.shard !== undefined && options.total !== undefined
      ? ` (shard ${options.shard}/${options.total})`
      : "";
  const title = options.heading ?? `Failed ${lane} files${shardLabel}`;
  return [
    `### ${title}`,
    "",
    ...sorted.map((file) => `- \`${file}\``),
    "",
    "Reproduce locally:",
    "```sh",
    localReproCommand(lane, sorted),
    "```",
    "",
  ].join("\n");
}

function recordRunningEvent(event: "start" | "end", file: string): void {
  const logPath = process.env.OPENSTEER_INTEGRATION_RUNNING_LOG;
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify({ event, file, at: Date.now() })}\n`);
  } catch {
    /* Diagnostics must never fail a test run. */
  }
}

/** Discovery comes from an unsharded Vitest list invocation of the same config. */
export default class InventoryReporter implements Reporter {
  private executed: string[] = [];
  private failed: string[] = [];
  private selected: string[] = [];

  onTestRunStart(specs: readonly TestSpecification[]) {
    this.selected = specs.map((spec) => repositoryPath(spec.moduleId)).sort();
  }

  onTestModuleStart(module: TestModule) {
    recordRunningEvent("start", repositoryPath(module.moduleId));
  }

  onTestModuleEnd(module: TestModule) {
    const file = repositoryPath(module.moduleId);
    recordRunningEvent("end", file);
    const meta = module.meta();
    if (module.state() !== "skipped" || ("quarantined" in meta && meta.quarantined === true))
      this.executed.push(file);
    if (module.state() === "failed") this.failed.push(file);
  }

  onTestRunEnd() {
    const path = process.env.CI_INVENTORY_PATH;
    if (!path) throw new Error("Missing CI_INVENTORY_PATH");
    const raw: unknown = JSON.parse(readFileSync(process.env.CI_DISCOVERY_PATH!, "utf8"));
    if (
      !Array.isArray(raw) ||
      raw.some((p) => !p || typeof p !== "object" || !("file" in p) || typeof p.file !== "string")
    )
      throw new Error("Invalid discovery");
    const discovered = raw.map((p) => repositoryPath(String(p.file))).sort();
    writeFileSync(
      path,
      JSON.stringify(
        {
          version: 1,
          lane: process.env.CI_LANE,
          shard: Number(process.env.CI_SHARD),
          total: Number(process.env.CI_SHARDS),
          discovered,
          selected: this.selected,
          executed: this.executed.sort(),
        },
        null,
        2,
      ) + "\n",
    );
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath && this.failed.length) {
      appendFileSync(
        summaryPath,
        formatFailureSummary({
          lane: process.env.CI_LANE,
          shard: process.env.CI_SHARD,
          total: process.env.CI_SHARDS,
          failedFiles: this.failed,
        }),
      );
    }
  }
}
