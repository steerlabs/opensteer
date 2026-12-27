/**
 * Launch a packaged Windows or Linux Opensteer from its unpacked directory in its own data folder,
 * as `scripts/smoke-desktop-release.ts` launches the Mac app: the Personal supervisor must
 * publish a ready Home and the Host must answer its health check. Linux runs it under Xvfb.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { delay } from "@opensteer/shared/delay";
import { windowsSystem32Path } from "@opensteer/shared/windowsSystem";
import { assertHomeSurvivesLostDatabase } from "./test-support/lost-database.js";

const usage = `Usage: pnpm --filter @opensteer/desktop exec tsx scripts/smoke-desktop-app.ts --executable PATH [--artifacts-dir DIR]

Launches the packaged Opensteer at PATH (release/win-unpacked/Opensteer.exe or
release/linux-unpacked/opensteer) in its own data folder on an ephemeral CI runner where
Opensteer never ran, and checks that its Home comes up healthy. On Linux it also checks that the
Home comes back by itself after PostgreSQL is told to stop, and after it hangs. Run it there under
xvfb-run where unprivileged user namespaces are allowed, for Chromium's sandbox; on Windows,
as a standard user, since PostgreSQL will not run with administrative rights.
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}
if (process.platform !== "win32" && process.platform !== "linux")
  throw new Error("The Mac launch check is scripts/smoke-desktop-release.ts.");

// Imported after the help check: it reaches the protocol and client packages.
const { assertEphemeralRunner, personalSelectionReady, personalSetupIntent } =
  await import("../../../scripts/smoke-desktop-release-profile.js");
const { openDesktopPrivateFilesystemSync } =
  await import("../src/secrets/desktop-private-files.js");

const { values } = parseArgs({
  options: { executable: { type: "string" }, "artifacts-dir": { type: "string" } },
});
if (!values.executable) throw new Error("--executable must name the packaged executable");
const executable = path.resolve(values.executable);
assertEphemeralRunner(process.env, false);

const started = performance.now();
const scratch = await realpath(
  await mkdtemp(path.join(process.env.RUNNER_TEMP ?? tmpdir(), "opensteer-launch-")),
);
// The folder a normal launch uses: a released app takes no other.
const appData =
  process.platform === "win32"
    ? process.env.APPDATA
    : (process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"));
if (!appData) throw new Error("APPDATA must name this user's roaming application data folder.");
const data = path.join(appData, "Opensteer");
if (existsSync(data)) throw new Error(`${data} exists; the check needs a computer without one.`);
const artifacts = path.resolve(values["artifacts-dir"] ?? path.join(scratch, "artifacts"));
await mkdir(artifacts, { recursive: true });
await mkdir(path.join(scratch, "tmp"), { mode: 0o700 });
await mkdir(appData, { recursive: true });

let app: ChildProcess | undefined;
let passed = false;
try {
  const [hostPort, postgresPort] = await freePorts();
  const resources = path.join(path.dirname(executable), "resources");
  const releaseBytes = await readFile(
    path.join(resources, "personal-runtime", "release.json"),
    "utf8",
  );
  const intent = personalSetupIntent(releaseBytes, hostPort, postgresPort);
  const nativeFsHelper = path.join(
    resources,
    "runner",
    process.platform === "win32" ? "opensteer-native-fs.exe" : "opensteer-native-fs",
  );
  // Bootstrap the data root through the packaged private-filesystem authority so
  // Windows applies the strict non-inherited ACL Desktop requires on startup.
  const privateFiles = openDesktopPrivateFilesystemSync({ binary: nativeFsHelper, root: data });
  await privateFiles.writeFileExclusive(
    path.join(data, "personal-deployment.v1.json"),
    JSON.stringify(intent),
  );
  const stdout = openSync(path.join(artifacts, "stdout.log"), "a", 0o600);
  const stderr = openSync(path.join(artifacts, "stderr.log"), "a", 0o600);
  try {
    const temporary = path.join(scratch, "tmp");
    app = spawn(executable, [], {
      env: {
        ...pick(process.env, [
          "PATH",
          "DISPLAY",
          "XAUTHORITY",
          "WAYLAND_DISPLAY",
          "XDG_SESSION_TYPE",
          "XDG_CURRENT_DESKTOP",
          "XDG_RUNTIME_DIR",
          "XDG_DATA_HOME",
          "XDG_CONFIG_HOME",
          "DBUS_SESSION_BUS_ADDRESS",
          "GNOME_KEYRING_CONTROL",
          "SystemRoot",
          "WINDIR",
          "COMSPEC",
          "LOCALAPPDATA",
          "APPDATA",
          "ProgramData",
          "PATHEXT",
        ]),
        HOME: homedir(),
        USERPROFILE: homedir(),
        TMPDIR: temporary,
        TEMP: temporary,
        TMP: temporary,
      },
      stdio: ["ignore", stdout, stderr],
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const child = app;
  const exited = new Promise<never>((_resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      reject(new Error(`Desktop exited before readiness: ${code ?? signal}`)),
    );
  });
  exited.catch(() => undefined);
  await Promise.race([exited, waitForSelection(intent.deploymentId, 120_000)]);
  const response = await fetch(`http://127.0.0.1:${hostPort}/healthz`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok || ((await response.json()) as { ok?: boolean }).ok !== true)
    throw new Error("Host health was not OK");
  // Windows has neither signal.
  if (process.platform === "linux")
    await Promise.race([
      exited,
      assertHomeSurvivesLostDatabase({
        dataDirectory: data,
        deploymentId: intent.deploymentId,
        hostPort,
        servicesDirectory: path.join(resources, "personal-runtime", "services"),
      }),
    ]);
  const output = (
    await Promise.all(
      ["stdout.log", "stderr.log"].map((name) => readFile(path.join(artifacts, name), "utf8")),
    )
  ).join("\n");
  if (/"event":"desktop\.(?:failed|preload\.error)"/u.test(output))
    throw new Error("Desktop reported a fatal or preload error");
  passed = true;
} catch (error) {
  const message = `Desktop launch check failed: ${String(error)}`;
  console.error(message);
  await writeFile(path.join(artifacts, "failure.txt"), `${message}\n`);
  process.exitCode = 1;
} finally {
  if (app?.pid && app.exitCode === null && app.signalCode === null) await stop(app);
  await cp(path.join(data, "logs"), path.join(artifacts, "logs"), { recursive: true }).catch(
    () => undefined,
  );
  await rm(data, { recursive: true, force: true });
  if (values["artifacts-dir"]) await rm(scratch, { recursive: true, force: true });
}
if (passed)
  console.log(
    `Desktop launch check passed in ${((performance.now() - started) / 1000).toFixed(1)}s`,
  );

async function waitForSelection(deploymentId: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const catalog = await readFile(path.join(data, "deployment-connections.v1.json"), "utf8").catch(
      () => null,
    );
    if (catalog !== null) {
      try {
        if (personalSelectionReady(catalog, deploymentId)) return;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    await delay(500);
  }
  throw new Error("Personal supervisor never published a ready selection");
}

/**
 * Linux quits on SIGTERM as the Mac does, and must quit cleanly. Windows has no signal to ask
 * with, so the check ends the process tree it started.
 */
async function stop(child: ChildProcess): Promise<void> {
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  if (process.platform === "win32") {
    const kill = spawnSync(
      windowsSystem32Path(process.env, "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 },
    );
    // It also fails when a child ends by itself in that moment, so the app's own exit decides.
    // A child it left behind still holds its files, and removing the data below fails.
    const said = `${kill.error?.message ?? `exit ${kill.status ?? "unknown"}`} ${kill.stderr ?? ""}`;
    const result = await Promise.race([exit, delay(15_000).then(() => null)]);
    if (!result) throw new Error(`Desktop did not exit after taskkill.exe: ${said}`);
    if (kill.status !== 0) console.log(`Desktop ended. taskkill.exe said: ${said}`);
    return;
  }
  child.kill("SIGTERM");
  const result = await Promise.race([exit, delay(35_000).then(() => null)]);
  if (!result) {
    child.kill("SIGKILL");
    throw new Error("Desktop did not quit through SIGTERM");
  }
  if (passed && (result.code !== 0 || result.signal !== null)) {
    passed = false;
    process.exitCode = 1;
    console.error(`Desktop quit unexpectedly: ${JSON.stringify(result)}`);
  }
}

async function freePorts(): Promise<[number, number]> {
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

function pick(environment: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => (environment[name] ? [[name, environment[name]!]] : [])),
  );
}
