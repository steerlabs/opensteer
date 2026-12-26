/**
 * Runs the web journeys listed in `journeys.ts`, one after another or `--jobs` of them at once,
 * and fails if any fails.
 *
 *   pnpm --filter @opensteer/web test:journeys [--shard 1/2] [--jobs 2] [--evidence DIR]
 *     [--inventory FILE] [name ...]
 *
 * Each journey runs with its own temporary directory under the evidence directory (default
 * `opensteer-web-journeys` in the system's), so its screenshots and results stay there. It
 * reaches that directory by a short link: Chromium opens a socket under its temporary directory,
 * and a socket's path may be about a hundred bytes at most.
 * Each journey has four times its listed time (two minutes at least): past that, its process
 * is killed and it fails, so one hung browser cannot hold the shard to the job's limit.
 * A failing journey does not stop the others; `journeys.json` there says how each one ended.
 * `--inventory` writes which journeys this shard ran, in the form CI's Check reads for every
 * sharded lane (ci-inventories.mjs), so a journey no shard ran fails Check.
 */
import { spawn } from "node:child_process";
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { journeyShard, webJourneys, type WebJourney } from "./journeys.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    evidence: { type: "string" },
    inventory: { type: "string" },
    jobs: { type: "string", default: "1" },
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

const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1)
  throw new Error("--jobs is how many journeys run at once.");

const results: { name: string; passed: boolean; seconds: number; exit: number | string }[] = [];
async function run(journey: WebJourney): Promise<void> {
  const directory = path.join(evidence, journey.name);
  await rm(directory, { force: true, recursive: true });
  await mkdir(directory, { recursive: true });
  // The journey's directory by a short name. Chromium's own socket goes under TMPDIR
  // (TMPDIR/org.chromium.Chromium.XXXXXX/SingletonSocket), and with CI's evidence directory and
  // a journey's name in front of it that path passed the limit: Chromium ended at launch.
  const short = await mkdtemp(path.join(tmpdir(), "osj-"));
  const link = path.join(short, "t");
  await symlink(directory, link, "junction");
  const boundMs = Math.max(120_000, journey.seconds * 4_000);
  // To a file: journeys that run at once do not mix their lines, and what one printed stays in
  // the evidence whatever happens to this process.
  const output = path.join(directory, "output.log");
  const log = await open(output, "w");
  const began = performance.now();
  const exit = await new Promise<number | string>((resolve) => {
    // tsx as a loader, not its command: the command opens a socket under TMPDIR, whose path
    // can pass the socket path limit there.
    const child = spawn(
      process.execPath,
      ["--import", "tsx", `scripts/${journey.name}-journey.ts`],
      {
        cwd: webRoot,
        // Every journey keeps its evidence under the system's temporary directory.
        env: { ...process.env, TMPDIR: link },
        stdio: ["ignore", log.fd, log.fd],
      },
    );
    const timer = setTimeout(() => {
      console.error(`=== ${journey.name}: still running after ${boundMs / 1_000} s; stopping it`);
      // Playwright's browser exits when the journey's end of its pipe closes.
      child.kill("SIGKILL");
      resolve(`timeout after ${boundMs / 1_000} s`);
    }, boundMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve(error.message);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve(code ?? signal ?? "unknown");
    });
  });
  // The link goes; what the journey wrote stays in its directory under the evidence directory.
  await rm(short, { force: true, recursive: true });
  await log.close();
  const seconds = Math.round((performance.now() - began) / 100) / 10;
  results.push({ name: journey.name, passed: exit === 0, seconds, exit });
  console.log(
    `\n=== ${journey.name}\n${await readFile(output, "utf8")}=== ${journey.name}: ${exit === 0 ? "passed" : `failed (${exit})`} in ${seconds} s`,
  );
}

// The longest first, so none of them starts last and runs on alone.
const waiting = [...chosen].sort((a, b) => b.seconds - a.seconds);
await Promise.all(
  Array.from({ length: jobs }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await run(next);
  }),
);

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
if (failed.length && process.env.GITHUB_STEP_SUMMARY)
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `### Failed web journeys (shard ${index}/${count})`,
      "",
      ...failed.map((result) => `- \`${result.name}\`: ${result.exit}`),
      "",
      "Reproduce locally:",
      "```sh",
      `pnpm --filter @opensteer/web test:journeys ${failed.map((result) => result.name).join(" ")}`,
      "```",
      "",
    ].join("\n"),
  );
process.exitCode = failed.length ? 1 : 0;
