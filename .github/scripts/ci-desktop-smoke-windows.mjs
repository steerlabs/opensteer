/**
 * The Windows desktop launch check, run as run-as-standard-user.ps1's disposable user inside a
 * Task Scheduler task: PostgreSQL refuses an administrator, as hosted runners' steps are.
 * Output goes to the log the step streams, and the result to the file it reads.
 *   node .github/scripts/ci-desktop-smoke-windows.mjs <spec.json>
 */
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node .github/scripts/ci-desktop-smoke-windows.mjs SPEC.json\nLaunches the unpacked Windows package as this user and writes the log and result from SPEC.json.",
  );
  process.exit(0);
}

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const environment = { ...process.env };
// Windows names variables case-insensitively; one spelling must survive.
for (const [name, value] of Object.entries(spec.environment)) {
  for (const key of Object.keys(environment))
    if (key.toLowerCase() === name.toLowerCase()) delete environment[key];
  environment[name] = value;
}
// The launch check keeps its scratch data under RUNNER_TEMP: point it at the directory the
// step lets this user write.
const launch = join(environment.RUNNER_TEMP, "launch");
environment.RUNNER_TEMP = launch;
const log = openSync(spec.log, "a");
const result = spawnSync(
  process.execPath,
  [
    "node_modules/tsx/dist/cli.mjs",
    "apps/desktop/scripts/smoke-desktop-app.ts",
    "--executable",
    join(spec.cwd, "apps", "desktop", "release", "win-unpacked", "Opensteer.exe"),
    "--artifacts-dir",
    join(launch, "launch-check"),
  ],
  { cwd: spec.cwd, env: environment, stdio: ["ignore", log, log], windowsHide: true },
);
if (result.error) writeFileSync(log, `${result.error.message}\n`);
closeSync(log);
const code = result.status ?? 1;
writeFileSync(spec.result, JSON.stringify({ code }));
process.exitCode = code;
