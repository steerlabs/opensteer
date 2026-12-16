/**
 * The Windows desktop launch check, run as run-as-standard-user.ps1's disposable user inside a
 * Task Scheduler task: PostgreSQL refuses an administrator, as hosted runners' steps are.
 * Output goes to the log the step streams, and the result to the file it reads.
 *   node .github/scripts/ci-desktop-smoke-windows.mjs <spec.json>
 * By default it launches the unpacked package. With OPENSTEER_WINDOWS_SMOKE_INSTALLER among the
 * spec's variables it installs that release installer silently as this user instead, launches
 * the installed app, then uninstalls it and checks that the person's data stays behind.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node .github/scripts/ci-desktop-smoke-windows.mjs SPEC.json\nLaunches the unpacked Windows package (or, with OPENSTEER_WINDOWS_SMOKE_INSTALLER, installs, launches and uninstalls the release installer) as this user and writes the log and result from SPEC.json.",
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
const installer = Object.entries(spec.environment).find(
  ([name]) => name.toUpperCase() === "OPENSTEER_WINDOWS_SMOKE_INSTALLER",
)?.[1];
let code = 1;
try {
  code = installer
    ? await installedLaunchCheck(installer)
    : launchCheck(join(spec.cwd, "apps", "desktop", "release", "win-unpacked", "Opensteer.exe"));
} catch (error) {
  say(`Windows installer check failed: ${error instanceof Error ? error.message : String(error)}`);
  code = 1;
}
closeSync(log);
writeFileSync(spec.result, JSON.stringify({ code }));
process.exitCode = code;

function say(line) {
  writeSync(log, `${line}\n`);
}

/** `smoke-desktop-app.ts` against a packaged executable until its Home is healthy. */
function launchCheck(executable) {
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/tsx/dist/cli.mjs",
      "apps/desktop/scripts/smoke-desktop-app.ts",
      "--executable",
      executable,
      "--artifacts-dir",
      join(launch, "launch-check"),
    ],
    { cwd: spec.cwd, env: environment, stdio: ["ignore", log, log], windowsHide: true },
  );
  if (result.error) say(result.error.message);
  return result.status ?? 1;
}

/**
 * The release installer as a person runs it: a silent per-user install with its uninstall
 * entry and Start menu shortcut, the installed app launched until Home is healthy, then the
 * registered silent uninstall, which removes the app and keeps the person's data
 * (`deleteAppDataOnUninstall: false`).
 */
async function installedLaunchCheck(installerPath) {
  if (!existsSync(installerPath)) throw new Error(`${installerPath} does not exist.`);
  const folders = inspect("folders");
  // NSIS installs a one-click, per-user app under the user's Programs folder, named by the
  // package name (`-c.extraMetadata.name=opensteer`), never the product name.
  const directory = win32.join(folders.localAppData, "Programs", "opensteer");
  const executable = win32.join(directory, "Opensteer.exe");
  const uninstaller = win32.join(directory, "Uninstall Opensteer.exe");
  if (existsSync(directory)) throw new Error(`${directory} exists before the install.`);

  say(`Installing ${installerPath} silently as this user.`);
  const install = spawnSync(installerPath, ["/S"], {
    env: environment,
    stdio: ["ignore", log, log],
    timeout: 10 * 60_000,
    windowsHide: true,
  });
  if (install.error) throw new Error(`The installer did not run: ${install.error.message}`);
  if (install.status !== 0) throw new Error(`The installer exited with ${install.status}.`);

  const installed = inspect("installation", { executable, uninstaller });
  if (!existsSync(executable)) throw new Error(`The installer did not install ${executable}.`);
  for (const name of ["Opensteer.exe", "Uninstall Opensteer.exe"])
    if (installed.signatures[name] !== "Valid")
      throw new Error(
        `The installed ${name} has no valid Authenticode signature (${installed.signatures[name] ?? "missing"}).`,
      );
  if (installed.uninstall.length !== 1)
    throw new Error(
      `Expected one uninstall entry for ${uninstaller}, found ${installed.uninstall.length}.`,
    );
  const [entry] = installed.uninstall;
  if (installed.shortcuts.length === 0)
    throw new Error(`No Start menu shortcut opens ${executable}.`);
  say(
    `Installed ${entry.displayName} ${entry.displayVersion} in ${directory} with ${installed.shortcuts.length} Start menu shortcut(s).`,
  );

  const launched = launchCheck(executable);
  if (launched !== 0) return launched;

  // The directory electron-builder's uninstaller deletes when told to delete app data, under
  // every name it knows the app by; it is also Opensteer's own `%APPDATA%\Opensteer`.
  const data = win32.join(folders.appData, "opensteer");
  const marker = win32.join(data, "uninstall-keeps-this.txt");
  mkdirSync(data, { recursive: true });
  writeFileSync(marker, "Opensteer's uninstaller must keep the person's data.\n");

  const quiet = /^"([^"]+)"\s+(.*)$/u.exec(entry.quietUninstallString ?? "");
  if (!quiet || quiet[1].toLowerCase() !== uninstaller.toLowerCase())
    throw new Error(`The uninstall entry runs ${entry.quietUninstallString}, not ${uninstaller}.`);
  const uninstallArguments = quiet[2].split(/\s+/u).filter(Boolean);
  if (!uninstallArguments.includes("/S"))
    throw new Error(`The quiet uninstall entry is not silent: ${entry.quietUninstallString}`);
  say(`Uninstalling with ${entry.quietUninstallString}.`);
  // NSIS's uninstaller copies itself out of the directory it removes and exits; the copy does
  // the work, so the check waits until the entry and the app are gone.
  const uninstall = spawnSync(quiet[1], uninstallArguments, {
    env: environment,
    stdio: ["ignore", log, log],
    timeout: 5 * 60_000,
    windowsHide: true,
  });
  if (uninstall.error) throw new Error(`The uninstaller did not run: ${uninstall.error.message}`);
  if (uninstall.status !== 0) throw new Error(`The uninstaller exited with ${uninstall.status}.`);
  // The uninstaller removes its entry last, after the files.
  const deadline = Date.now() + 3 * 60_000;
  let remaining = inspect("installation", { executable, uninstaller });
  while ((remaining.uninstall.length > 0 || existsSync(executable)) && Date.now() < deadline) {
    await sleep(1_000);
    remaining = inspect("installation", { executable, uninstaller });
  }
  if (existsSync(executable)) throw new Error(`The uninstaller left ${executable}.`);
  if (remaining.uninstall.length > 0) throw new Error("The uninstaller left its uninstall entry.");
  // The launch check ends the app's process tree by force, so a runtime process can outlive it
  // and keep a file busy; that leaves the directory, which is reported rather than failed.
  if (existsSync(directory)) say(`Note: the uninstaller left ${directory} behind.`);
  if (remaining.shortcuts.length > 0)
    throw new Error(`The uninstaller left ${remaining.shortcuts.join(", ")}.`);
  if (!existsSync(marker)) throw new Error(`The uninstaller deleted the app data in ${data}.`);
  say("Installed, launched and uninstalled Opensteer; the app data stayed.");
  return 0;
}

/**
 * Read what Windows itself says about this user: the known folders (not the variables a step
 * may pass through), or the uninstall entries and Start menu shortcuts for an installation.
 */
function inspect(subject, paths = {}) {
  const script =
    subject === "folders"
      ? "[pscustomobject]@{ localAppData = [Environment]::GetFolderPath('LocalApplicationData'); " +
        "appData = [Environment]::GetFolderPath('ApplicationData') }"
      : [
          "$uninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'",
          "$entries = [object[]]@(Get-ChildItem -LiteralPath $uninstallKey -ErrorAction SilentlyContinue | " +
            "ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath } | " +
            "Where-Object { ([string]$_.UninstallString).StartsWith([char]34 + $env:OPENSTEER_SMOKE_UNINSTALLER + [char]34, [StringComparison]::OrdinalIgnoreCase) } | " +
            "ForEach-Object { [pscustomobject]@{ displayName = [string]$_.DisplayName; " +
            "displayVersion = [string]$_.DisplayVersion; quietUninstallString = [string]$_.QuietUninstallString } })",
          "$shell = New-Object -ComObject WScript.Shell",
          "$shortcuts = [string[]]@(Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('Programs')) -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | " +
            "Where-Object { [string]::Equals($shell.CreateShortcut($_.FullName).TargetPath, $env:OPENSTEER_SMOKE_EXECUTABLE, [StringComparison]::OrdinalIgnoreCase) } | " +
            "ForEach-Object { $_.FullName })",
          "$signatures = [ordered]@{}",
          "foreach ($file in @($env:OPENSTEER_SMOKE_EXECUTABLE, $env:OPENSTEER_SMOKE_UNINSTALLER)) { " +
            "if (Test-Path -LiteralPath $file) { $signatures[[IO.Path]::GetFileName($file)] = [string](Get-AuthenticodeSignature -LiteralPath $file).Status } }",
          "[pscustomobject]@{ uninstall = $entries; shortcuts = $shortcuts; signatures = [pscustomobject]$signatures }",
        ].join("; ");
  const result = spawnSync(
    win32.join(
      environment.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-Command",
      "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; " +
        "Remove-TypeData System.Array -ErrorAction SilentlyContinue; " +
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
        `ConvertTo-Json -Compress -Depth 4 -InputObject (& { ${script} })`,
    ],
    {
      encoding: "utf8",
      env: {
        ...Object.fromEntries(
          Object.entries(environment).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"),
        ),
        OPENSTEER_SMOKE_EXECUTABLE: paths.executable ?? "",
        OPENSTEER_SMOKE_UNINSTALLER: paths.uninstaller ?? "",
      },
      timeout: 60_000,
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `Reading the ${subject} failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  const value = JSON.parse(result.stdout.replace(/^\uFEFF/u, ""));
  const list = (items) => (items == null ? [] : Array.isArray(items) ? items : [items]);
  return subject === "folders"
    ? value
    : {
        uninstall: list(value.uninstall),
        shortcuts: list(value.shortcuts),
        signatures: value.signatures ?? {},
      };
}
