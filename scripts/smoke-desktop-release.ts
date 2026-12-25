import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, watch } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir, homedir } from "node:os";
import { guestAllowed } from "../apps/desktop/scripts/journey-isolation.js";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  bestEffortLog,
  bounded as runBounded,
  command as runCommand,
  fileTrace,
  stopCaptured,
} from "./smoke-desktop-release-command.js";
import { descendantPids } from "./smoke-desktop-release-processes.js";
import {
  observerPythonFlags,
  observerScript,
  observerStartup,
  probeObserverPython,
  resolveObserverPython,
} from "./smoke-desktop-release-python.js";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: pnpm exec tsx scripts/smoke-desktop-release.ts --executable PATH [--artifacts-dir DIR] [--install-in-applications]\nLaunches packaged Desktop in its own data folder, on a Mac that has none. Only disposable CI runners may install the test copy in /Applications.",
  );
  process.exit(0);
}

// Imported after the help check: it reaches the protocol and client packages.
const { assertEphemeralRunner, personalSelectionReady, personalSetupIntent } =
  await import("./smoke-desktop-release-profile.js");

const { values } = parseArgs({
  options: {
    executable: { type: "string" },
    "artifacts-dir": { type: "string" },
    "install-in-applications": { type: "boolean" },
  },
});
if (!values.executable) throw Error("--executable must name the packaged executable");
const ciInstall = values["install-in-applications"] === true;
if (ciInstall && (process.env.GITHUB_ACTIONS !== "true" || process.env.CI !== "true"))
  throw Error("Installing the check copy in /Applications is allowed only in GitHub Actions");
const runnerHome = await realpath(homedir());
assertEphemeralRunner(process.env, guestAllowed(runnerHome));
const started = performance.now();
const scratch = await realpath(
  await mkdtemp(path.join(process.env.RUNNER_TEMP ?? tmpdir(), "opensteer-launch-")),
);
// The folder a normal launch uses: a released app takes no other, so the check asks for a Mac
// where Opensteer never ran rather than for a way to move it.
const data = path.join(runnerHome, "Library", "Application Support", "Opensteer");
const artifacts = path.resolve(values["artifacts-dir"] ?? path.join(scratch, "artifacts"));
await mkdir(artifacts, { recursive: true });
await mkdir(path.join(scratch, "tmp"), { mode: 0o700 });
await mkdir(data, { mode: 0o700 });
const roots = new Set<number>();
const children = new Set<number>();
let app: ChildProcess | undefined;
let quitting = false;
let passed = false;
let installed: string | undefined;
let step = "preparing the isolated packaged app";
const failure = new AbortController();
const log = bestEffortLog();
function capture() {
  const table = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 2_000 });
  for (const root of roots) for (const pid of descendantPids(table, root)) children.add(pid);
}
function killCaptured() {
  try {
    capture();
  } catch {
    /* Retain already captured identities if ps fails. */
  }
  stopCaptured([...children].reverse().concat([...roots]), (text) =>
    log(path.join(artifacts, "cleanup.log"), text),
  );
}
const hardDeadline = setTimeout(() => {
  log(path.join(artifacts, "failure.txt"), `180-second deadline: ${step}\n`);
  killCaptured();
  process.exit(1);
}, 180_000);
const trace = fileTrace(path.join(artifacts, "observer.log"), log);
function bounded<T>(name: string, milliseconds: number, work: (signal: AbortSignal) => Promise<T>) {
  step = name;
  return runBounded(name, milliseconds, work, failure, trace);
}
function command(program: string, args: string[], timeout = 10_000) {
  return runCommand(program, args, timeout, roots, trace);
}
async function ports(): Promise<[number, number]> {
  const servers = [net.createServer(), net.createServer()];
  try {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      ),
    );
    return servers.map((server) => (server.address() as net.AddressInfo).port) as [number, number];
  } finally {
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  }
}
async function waitForSelection(deploymentId: string, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let dirty = false,
      checking = false;
    const observer = watch(data, { recursive: false }, () => {
      dirty = true;
      void check();
    });
    const finish = (error?: unknown) => {
      observer.close();
      signal.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const aborted = () => finish(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    observer.on("error", finish);
    async function check() {
      if (checking) return;
      checking = true;
      try {
        // Drain file events, rather than polling the profile or sleeping.
        do {
          dirty = false;
          capture();
          try {
            const catalog = await readFile(
              path.join(data, "deployment-connections.v1.json"),
              "utf8",
            );
            if (personalSelectionReady(catalog, deploymentId)) {
              finish();
              return;
            }
          } catch (error) {
            if (!(
              error instanceof SyntaxError ||
              (error instanceof Error && "code" in error && error.code === "ENOENT")
            ))
              throw error;
          }
        } while (dirty && !signal.aborted);
      } catch (error) {
        finish(error);
      } finally {
        checking = false;
      }
    }
    dirty = true;
    void check();
  });
}
let exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
try {
  step = "observer interpreter preflight failed";
  const python = await resolveObserverPython(process.env);
  trace({ event: "observer.probe", output: await probeObserverPython(python, roots) });
  function observe(args: string[]) {
    return runCommand(
      python,
      [...observerPythonFlags, observerScript, ...args],
      11_000,
      roots,
      trace,
      observerStartup,
    );
  }
  step = "preparing the isolated packaged app";
  const sourceExecutable = path.resolve(values.executable);
  const bundle = path.resolve(path.dirname(sourceExecutable), "../..");
  if (!bundle.endsWith(".app")) throw Error("Executable must be inside App.app/Contents/MacOS");
  let copy: string;
  if (ciInstall) {
    installed = `/Applications/opensteer-launch-${crypto.randomUUID()}`;
    await command("sudo", ["-n", "mkdir", installed]);
    copy = path.join(installed, path.basename(bundle));
    await command("sudo", ["-n", "/usr/bin/ditto", bundle, copy], 20_000);
  } else {
    copy = path.join(scratch, path.basename(bundle));
    await command("/usr/bin/ditto", [bundle, copy], 20_000);
  }
  const [hostPort, postgresPort] = await bounded(
    "loopback ports could not be reserved",
    5_000,
    ports,
  );
  const releaseBytes = await readFile(
    path.join(copy, "Contents/Resources/personal-runtime/release.json"),
    "utf8",
  );
  const intent = personalSetupIntent(releaseBytes, hostPort, postgresPort);
  await writeFile(path.join(data, "personal-deployment.v1.json"), JSON.stringify(intent), {
    mode: 0o600,
  });
  step = "packaged main process did not start";
  const stdout = openSync(path.join(artifacts, "stdout.log"), "a", 0o600);
  const stderr = openSync(path.join(artifacts, "stderr.log"), "a", 0o600);
  try {
    app = spawn(path.join(copy, "Contents/MacOS", path.basename(sourceExecutable)), [], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: runnerHome,
        TMPDIR: path.join(scratch, "tmp"),
      },
      stdio: ["ignore", stdout, stderr],
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const child = app;
  if (child.pid) roots.add(child.pid);
  trace({ event: "app.launched", pid: child.pid });
  exit = new Promise((resolve) => {
    child.once("error", (error) => failure.abort(error));
    child.once("exit", (code, signal) => {
      if (!quitting) failure.abort(Error(`Desktop exited before readiness: ${code ?? signal}`));
      resolve({ code, signal });
    });
  });
  await bounded(
    "packaged main process did not start",
    5_000,
    () =>
      new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      }),
  );
  await bounded("Personal supervisor never published a ready selection", 95_000, (signal) =>
    waitForSelection(intent.deploymentId, signal),
  );
  await bounded("Personal Host health did not respond", 5_000, async (signal) => {
    const response = await fetch(`http://127.0.0.1:${hostPort}/healthz`, { signal });
    if (!response.ok || ((await response.json()) as { ok?: boolean }).ok !== true)
      throw Error("Host health was not OK");
  });
  await bounded("renderer never presented its loaded window", 12_000, () =>
    observe(["window", String(child.pid), "10"]),
  );
  // The window shows before its page loads, so a blank one passes the check above. A Stable can be
  // made from an Insider up to 0.2.186, which does not say when its page is there.
  const mounted = "desktop.interface.mounted";
  const program = await readFile(path.join(copy, "Contents/Resources/app.asar"));
  if (program.includes(mounted))
    await bounded("the window's interface never mounted", 12_000, async (signal) => {
      const events = path.join(artifacts, "stdout.log");
      while (!(await readFile(events, "utf8")).includes(`"event":"${mounted}"`))
        await delay(200, undefined, { signal });
    });
  const output = (
    await Promise.all(
      ["stdout.log", "stderr.log"].map((name) => readFile(path.join(artifacts, name), "utf8")),
    )
  ).join("\n");
  if (/"event":"desktop\.(?:failed|preload\.error)"/u.test(output))
    throw Error("Desktop reported a fatal or preload error");
  capture();
  quitting = true;
  child.kill("SIGTERM");
  const result = await bounded("desktop did not quit through SIGTERM", 35_000, () => exit!);
  if (result.code !== 0 || result.signal !== null)
    throw Error(`Desktop quit unexpectedly: ${JSON.stringify(result)}`);
  await bounded("captured desktop children did not exit", 12_000, () =>
    observe(["exit", ...[...children].map(String)]),
  );
  passed = true;
} catch (error) {
  const message = `${step}: ${String(error)}\nPhase and child output trace: ${path.join(artifacts, "observer.log")}`;
  console.error(message);
  await writeFile(path.join(artifacts, "failure.txt"), message + "\n");
  if (ciInstall)
    await command(
      "/usr/sbin/screencapture",
      ["-x", path.join(artifacts, "screen.png")],
      5_000,
    ).catch(() => {});
  process.exitCode = 1;
} finally {
  if (app?.pid && app.exitCode === null && app.signalCode === null) {
    capture();
    quitting = true;
    app.kill("SIGTERM");
    await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 35_000).unref())]);
  }
  await cp(path.join(data, "logs"), path.join(artifacts, "logs"), { recursive: true }).catch(
    () => {},
  );
  killCaptured();
  if (installed) await command("sudo", ["-n", "rm", "-rf", installed], 10_000);
  await rm(data, { recursive: true, force: true });
  // Preserve evidence when the caller did not provide an external artifacts directory.
  if (values["artifacts-dir"]) await rm(scratch, { recursive: true, force: true });
  clearTimeout(hardDeadline);
}

if (passed)
  console.log(
    `Desktop external launch check passed in ${((performance.now() - started) / 1000).toFixed(1)}s`,
  );
