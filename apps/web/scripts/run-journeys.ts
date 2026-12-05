/**
 * Runs the web journeys listed in `journeys.ts`, one after another, and fails if any fails.
 *
 *   pnpm --filter @opensteer/web test:journeys [--shard 1/2] [--evidence DIR] [--inventory FILE]
 *     [name ...]
 *
 * Each journey runs with its own temporary directory under the evidence directory (default
 * `opensteer-web-journeys` in the system's), so its screenshots and results stay there. It
 * reaches that directory by a short link: Chromium opens a socket under its temporary directory,
 * and a socket's path may be about a hundred bytes at most.
 * The production mock web bundle is built once per runner invocation and shared read-only across
 * journeys via `OPENSTEER_MOCK_WEB_BUILD_DIR`. Each journey has its own process-group deadline
 * derived from `journey.seconds` so a hung browser never stalls the whole job.
 * A failing journey does not stop the others; `journeys.json` there says how each one ended.
 * `--inventory` writes which journeys this shard ran, in the form CI's Check reads for every
 * sharded lane (ci-inventories.mjs), so a journey no shard ran fails Check.
 */
import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { journeyShard, webJourneys, type WebJourney } from "./journeys.js";
import { buildMockWeb } from "./mock-web-journey.js";

function journeyTimeoutMs(journey: WebJourney): number {
  const override = Number(process.env.OPENSTEER_WEB_JOURNEY_TIMEOUT_MS);
  if (Number.isInteger(override) && override > 0) return override;
  return Math.max(120_000, journey.seconds * 4_000);
}

function killChildGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    /* Already exited. */
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    evidence: { type: "string" },
    inventory: { type: "string" },
    shard: { type: "string" },
  },
});
if (values.inventory && positionals.length)
  throw new Error("An inventory is of a whole shard: name no journeys with --inventory.");
const [index, count] = (values.shard ?? "1/1").split("/").map(Number);
const unknown = positionals.filter((name) => !webJourneys.some((journey) => journey.name === name));
if (unknown.length) throw new Error(`No web journey named ${unknown.join(", ")}.`);
const chosen = journeyShard(webJourneys, index!, count!).filter(
  (journey) => !positionals.length || positionals.includes(journey.name),
);
const evidence = path.resolve(values.evidence ?? path.join(tmpdir(), "opensteer-web-journeys"));
const webRoot = path.resolve(import.meta.dirname, "..");
await mkdir(evidence, { recursive: true });

const sharedBuildDir =
  process.env.OPENSTEER_MOCK_WEB_BUILD_DIR ?? (await mkdtemp(path.join(tmpdir(), "osj-build-")));
const ownsSharedBuild = !process.env.OPENSTEER_MOCK_WEB_BUILD_DIR;
const results: { name: string; passed: boolean; seconds: number; exit: number | string }[] = [];

try {
  if (ownsSharedBuild && chosen.length) {
    const buildStart = performance.now();
    await buildMockWeb(sharedBuildDir);
    console.log(
      `Built shared mock web bundle in ${((performance.now() - buildStart) / 1000).toFixed(1)} s`,
    );
  }

  for (const journey of chosen) {
    const directory = path.join(evidence, journey.name);
    await rm(directory, { force: true, recursive: true });
    await mkdir(directory, { recursive: true });
    // The journey's directory by a short name. Chromium's own socket goes under TMPDIR
    // (TMPDIR/org.chromium.Chromium.XXXXXX/SingletonSocket), and with CI's evidence directory and
    // a journey's name in front of it that path passed the limit: Chromium ended at launch.
    const short = await mkdtemp(path.join(tmpdir(), "osj-"));
    const link = path.join(short, "t");
    await symlink(directory, link, "junction");
    const boundMs = journeyTimeoutMs(journey);
    console.log(`\n=== ${journey.name} (bound ${Math.round(boundMs / 1000)} s)`);
    const began = performance.now();
    const exit = await new Promise<number | string>((resolve) => {
      // tsx as a loader, not its command: the command opens a socket under TMPDIR, whose path
      // can pass the socket path limit there.
      const child = spawn(
        process.execPath,
        ["--import", "tsx", `scripts/${journey.name}-journey.ts`],
        {
          cwd: webRoot,
          detached: process.platform !== "win32",
          // Every journey keeps its evidence under the system's temporary directory.
          env: {
            ...process.env,
            TMPDIR: link,
            OPENSTEER_MOCK_WEB_BUILD_DIR: sharedBuildDir,
          },
          stdio: "inherit",
        },
      );
      let timedOut = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        console.error(
          `=== ${journey.name}: timed out after ${Math.round(boundMs / 1000)} s; terminating process group`,
        );
        killChildGroup(child.pid, "SIGTERM");
        forceKillTimer = setTimeout(() => killChildGroup(child.pid, "SIGKILL"), 2_000);
        forceKillTimer.unref();
      }, boundMs);
      const finish = (outcome: number | string) => {
        clearTimeout(timer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        killChildGroup(child.pid, "SIGKILL");
        resolve(timedOut ? `timeout (${Math.round(boundMs / 1000)}s)` : outcome);
      };
      child.on("error", (error) => finish(error.message));
      child.on("close", (code, signal) => finish(code ?? signal ?? "unknown"));
    });
    // The link goes; what the journey wrote stays in its directory under the evidence directory.
    await rm(short, { force: true, recursive: true });
    const seconds = Math.round((performance.now() - began) / 100) / 10;
    results.push({ name: journey.name, passed: exit === 0, seconds, exit });
    console.log(`=== ${journey.name}: ${exit === 0 ? "passed" : `failed (${exit})`} in ${seconds} s`);
  }
} finally {
  if (ownsSharedBuild) await rm(sharedBuildDir, { force: true, recursive: true });
}

await writeFile(path.join(evidence, "journeys.json"), `${JSON.stringify(results, null, 2)}\n`);
if (values.inventory)
  await writeFile(
    path.resolve(values.inventory),
    `${JSON.stringify(
      {
        version: 1,
        lane: "journeys",
        shard: index,
        total: count,
        discovered: webJourneys.map((journey) => journey.name).sort(),
        executed: results.map((result) => result.name).sort(),
      },
      null,
      2,
    )}\n`,
  );
console.log(`\nWeb journeys, shard ${index}/${count}:`);
for (const result of results)
  console.log(`  ${result.passed ? "ok  " : "FAIL"} ${result.name} (${result.seconds} s)`);
const failed = results.filter((result) => !result.passed);
console.log(
  `${results.length - failed.length} of ${results.length} passed; evidence in ${evidence}`,
);
if (failed.length && process.env.GITHUB_STEP_SUMMARY) {
  const names = failed.map((result) => result.name).join(" ");
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `### Failed web journeys (shard ${index}/${count})`,
      "",
      ...failed.map((result) => `- \`${result.name}\` (${result.exit}, ${result.seconds} s)`),
      "",
      "Reproduce locally:",
      "```sh",
      `pnpm --filter @opensteer/web test:journeys ${names}`,
      "```",
      "",
    ].join("\n"),
  );
}
process.exitCode = failed.length ? 1 : 0;
