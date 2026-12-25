/**
 * The Windows desktop launch check, run as run-as-standard-user.ps1's disposable user inside a
 * Task Scheduler task: PostgreSQL refuses an administrator, as hosted runners' steps are.
 * Output goes to the log the step streams, and the result to the file it reads.
 *   node .github/scripts/ci-desktop-smoke-windows.mjs <spec.json>
 * By default it launches the unpacked package. With OPENSTEER_WINDOWS_SMOKE_INSTALLER among the
 * spec's variables it installs that release installer silently as this user instead, launches
 * the installed app, then uninstalls it and checks that the person's data stays behind.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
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
const unsignedInstaller =
  Object.entries(spec.environment).find(
    ([name]) => name.toUpperCase() === "OPENSTEER_WINDOWS_SMOKE_UNSIGNED",
  )?.[1] === "1";
let code = 1;
try {
  if (installer) {
    code = await installedLaunchCheck(installer);
  } else {
    const executable = join(
      spec.cwd,
      "apps",
      "desktop",
      "release",
      "win-unpacked",
      "Opensteer.exe",
    );
    code = launchCheck(executable);
    if (code === 0) {
      await verifyStagedPostgres(executable);
      verifyUpstreamWindowsSignatures(executable);
    }
  }
} catch (error) {
  say(
    `Windows ${installer ? "installer" : "launch"} check failed: ${error instanceof Error ? error.message : String(error)}`,
  );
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

  const installed = inspect("installation", { executable, uninstaller, signatures: true });
  if (!existsSync(executable)) throw new Error(`The installer did not install ${executable}.`);
  const expectedSignatureStatus = unsignedInstaller ? "NotSigned" : "Valid";
  for (const name of ["Opensteer.exe", "Uninstall Opensteer.exe"])
    if (installed.signatures[name] !== expectedSignatureStatus)
      throw new Error(
        unsignedInstaller
          ? `The unsigned test installer's ${name} must report NotSigned (got ${installed.signatures[name] ?? "missing"}).`
          : `The installed ${name} has no valid Authenticode signature (${installed.signatures[name] ?? "missing"}).`,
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
  await verifyStagedPostgres(executable);
  if (unsignedInstaller) verifyUpstreamWindowsSignatures(executable);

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
  // The uninstaller removes its entry last, after the files and the shortcuts, and tries each
  // shortcut once. Until the entry is gone, open nothing it deletes: a shortcut whose target is
  // being read stays for good, and a program whose signature is read denies access.
  const deadline = Date.now() + 3 * 60_000;
  let remaining = inspect("installation", { uninstaller });
  while ((remaining.uninstall.length > 0 || existsSync(executable)) && Date.now() < deadline) {
    await sleep(1_000);
    remaining = inspect("installation", { uninstaller });
  }
  if (existsSync(executable)) throw new Error(`The uninstaller left ${executable}.`);
  if (remaining.uninstall.length > 0) throw new Error("The uninstaller left its uninstall entry.");
  const { shortcuts } = inspect("installation", { executable, uninstaller });
  // The launch check ends the app's process tree by force, so a runtime process can outlive it
  // and keep a file busy; that leaves the directory, which is reported rather than failed.
  if (existsSync(directory)) say(`Note: the uninstaller left ${directory} behind.`);
  if (shortcuts.length > 0) throw new Error(`The uninstaller left ${shortcuts.join(", ")}.`);
  if (!existsSync(marker)) throw new Error(`The uninstaller deleted the app data in ${data}.`);
  say("Installed, launched and uninstalled Opensteer; the app data stayed.");
  return 0;
}

/**
 * Prove the staged Windows PostgreSQL runtime runs cleanly under a System32-only PATH (no
 * runner toolchain DLLs on PATH, complementing the build-time PE closure check for app-local
 * Visual C++ libraries): initdb, postgres, pg_isready, psql (plpgsql, snowball, LATIN1/WIN1252
 * conversions, and pg_available_extensions === {plpgsql}), and a pg_dump -Fc / pg_restore
 * round-trip.
 */
async function verifyStagedPostgres(executable) {
  const postgresBin = win32.join(
    win32.dirname(executable),
    "resources",
    "personal-runtime",
    "postgres",
    "bin",
  );
  const pgRoot = join(launch, "postgres-smoke");
  const pgData = join(pgRoot, "data");
  const pgTemp = join(pgRoot, "tmp");
  const pwFile = join(pgRoot, "pw.txt");
  const dumpFile = join(pgRoot, "smoke.dump");
  const password = "opensteer-smoke-password";
  rmSync(pgRoot, { force: true, recursive: true });
  mkdirSync(pgTemp, { recursive: true });
  writeFileSync(pwFile, `${password}\n`, "utf8");

  const systemRoot = environment.SystemRoot || environment.WINDIR || "C:\\Windows";
  const pgEnv = {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    COMSPEC: environment.COMSPEC || win32.join(systemRoot, "System32", "cmd.exe"),
    PATH: `${win32.join(systemRoot, "System32")};${systemRoot}`,
    TEMP: pgTemp,
    TMP: pgTemp,
    LANG: "C",
    LC_ALL: "C",
  };
  const runPg = (tool, args, extraEnv = {}, timeout = 60_000) => {
    const result = spawnSync(win32.join(postgresBin, tool), args, {
      cwd: pgRoot,
      encoding: "utf8",
      env: { ...pgEnv, ...extraEnv },
      timeout,
      windowsHide: true,
    });
    if (result.error) throw new Error(`${tool} failed to start: ${result.error.message}`);
    if (result.status !== 0)
      throw new Error(
        `${tool} exited with ${result.status}: ${(result.stderr || result.stdout || "").trim()}`,
      );
    return (result.stdout || "").trim();
  };

  say("Verifying staged PostgreSQL closure under a System32-only PATH.");
  runPg(
    "initdb.exe",
    [
      "--pgdata",
      pgData,
      "--username",
      "opensteer",
      "--auth-local=scram-sha-256",
      "--auth-host=scram-sha-256",
      "--encoding=UTF8",
      "--no-locale",
      `--pwfile=${pwFile}`,
    ],
    {},
    180_000,
  );

  const port = await freePort();
  let server;
  let serverExit;
  try {
    server = spawn(
      win32.join(postgresBin, "postgres.exe"),
      [
        "-D",
        pgData,
        "-p",
        String(port),
        "-c",
        "listen_addresses=127.0.0.1",
        "-c",
        "unix_socket_directories=",
        "-c",
        "password_encryption=scram-sha-256",
        "-c",
        "logging_collector=off",
        "-c",
        "max_parallel_workers_per_gather=0",
        "-c",
        "max_wal_size=256MB",
        "-c",
        "wal_level=minimal",
        "-c",
        "max_wal_senders=0",
        "-c",
        "max_replication_slots=0",
        "-c",
        "max_logical_replication_workers=0",
      ],
      { cwd: pgRoot, env: pgEnv, stdio: ["ignore", log, log], windowsHide: true },
    );
    let exited = false;
    let spawnError;
    serverExit = new Promise((resolve) => {
      server.once("error", (error) => {
        spawnError = error;
        exited = true;
        resolve({ code: null, signal: null });
      });
      server.once("exit", (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
    });

    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`Staged postgres.exe failed to start: ${spawnError.message}`);
      if (exited) throw new Error("Staged postgres.exe exited before becoming ready.");
      const probe = spawnSync(
        win32.join(postgresBin, "pg_isready.exe"),
        ["-h", "127.0.0.1", "-p", String(port), "-U", "opensteer"],
        { cwd: pgRoot, encoding: "utf8", env: pgEnv, timeout: 10_000, windowsHide: true },
      );
      if (!probe.error && probe.status === 0) {
        ready = true;
        break;
      }
      await sleep(250);
    }
    if (!ready) throw new Error("Staged postgres.exe did not become ready within 30s.");

    const psql = (sql, options = {}) =>
      runPg(
        "psql.exe",
        [
          "-X",
          "-h",
          "127.0.0.1",
          "-p",
          String(port),
          "-U",
          "opensteer",
          "-d",
          options.database ?? "postgres",
          "-v",
          "ON_ERROR_STOP=1",
          "-At",
          "-c",
          sql,
        ],
        { PGPASSWORD: password, ...options.extraEnv },
      );

    const expectSql = (label, actual, expected) => {
      if (actual !== expected)
        throw new Error(
          `Staged PostgreSQL ${label} returned ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}.`,
        );
    };

    psql("DO $$ BEGIN PERFORM 1; END $$;");
    expectSql("dict_snowball", psql("SELECT to_tsvector('english', 'running')::text;"), "'run':1");
    expectSql(
      "utf8_and_iso8859_1",
      psql(
        "SELECT encode(convert_to(convert_from(decode('e9', 'hex'), 'LATIN1'), 'UTF8'), 'hex');",
      ),
      "c3a9",
    );
    expectSql(
      "utf8_and_win",
      psql(
        "SELECT encode(convert_to(convert_from(decode('e9', 'hex'), 'WIN1252'), 'UTF8'), 'hex');",
      ),
      "c3a9",
    );
    const win1252 = spawnSync(
      win32.join(postgresBin, "psql.exe"),
      [
        "-X",
        "-h",
        "127.0.0.1",
        "-p",
        String(port),
        "-U",
        "opensteer",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-At",
        "-c",
        "SELECT chr(233);",
      ],
      {
        cwd: pgRoot,
        env: { ...pgEnv, PGPASSWORD: password, PGCLIENTENCODING: "WIN1252" },
        timeout: 60_000,
        windowsHide: true,
      },
    );
    if (win1252.error || win1252.status !== 0)
      throw new Error(
        `psql.exe WIN1252 check failed: ${win1252.error?.message ?? win1252.stderr?.toString("utf8").trim()}`,
      );
    const win1252Hex = win1252.stdout.toString("hex").replace(/(?:0d)?0a$/u, "");
    expectSql("WIN1252 client_encoding", win1252Hex, "e9");
    expectSql(
      "pg_available_extensions",
      psql(
        "SELECT COALESCE(string_agg(name, ',' ORDER BY name), '') FROM pg_available_extensions;",
      ),
      "plpgsql",
    );

    psql(
      "CREATE TABLE smoke_backup (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO smoke_backup VALUES (1, 'restored-ok');",
    );
    runPg(
      "pg_dump.exe",
      ["-h", "127.0.0.1", "-p", String(port), "-U", "opensteer", "-Fc", "-f", dumpFile, "postgres"],
      { PGPASSWORD: password },
    );
    psql("CREATE DATABASE smoke_restore;");
    runPg(
      "pg_restore.exe",
      ["-h", "127.0.0.1", "-p", String(port), "-U", "opensteer", "-d", "smoke_restore", dumpFile],
      { PGPASSWORD: password },
    );
    expectSql(
      "pg_dump/pg_restore",
      psql("SELECT label FROM smoke_backup WHERE id = 1;", { database: "smoke_restore" }),
      "restored-ok",
    );
    say("Staged PostgreSQL closure check passed.");
  } finally {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      spawnSync(
        win32.join(systemRoot, "System32", "taskkill.exe"),
        ["/PID", String(server.pid), "/T", "/F"],
        { windowsHide: true, timeout: 15_000 },
      );
      await Promise.race([serverExit, sleep(15_000)]);
    }
    try {
      rmSync(pgRoot, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 });
    } catch (error) {
      say(
        `Note: could not remove ${pgRoot}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function freePort() {
  const server = net.createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Could not allocate a free loopback port.");
    return address.port;
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

/**
 * Verify every pinned upstream-signed PE inside the packaged app against its exact publisher DN,
 * embedded Authenticode signature type, RFC 3161 timestamp, and code-signing EKU so vendor
 * signature regressions fail on PR CI even before a signed release runs.
 */
function verifyUpstreamWindowsSignatures(executable) {
  const appRoot = win32.dirname(executable);
  const { verifyWindowsUpstreamSignatures } = createRequire(import.meta.url)(
    join(spec.cwd, "apps", "desktop", "scripts", "windows-signing.cjs"),
  );
  const walk = (directory) =>
    readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      .flatMap((entry) => {
        const entryPath = win32.join(directory, entry.name);
        if (entry.isSymbolicLink())
          throw new Error(`Unexpected symlink in packaged Windows app: ${entryPath}`);
        if (entry.isDirectory()) return walk(entryPath);
        if (!/\.(?:exe|dll|node)$/iu.test(entry.name)) return [];
        if (!entry.isFile()) throw new Error(`${entryPath} must be a regular file.`);
        return [entryPath];
      });
  const programs = walk(appRoot);
  const summary = verifyWindowsUpstreamSignatures(appRoot, programs, { env: environment });
  if (summary.upstreamCount === 0)
    throw new Error(`Found no pinned upstream Windows PE files under ${appRoot}.`);
  say(
    `Verified ${summary.upstreamCount} pinned upstream Windows PE signature(s) (${summary.releaseCount} release-signed PE(s)).`,
  );
}

/**
 * Read what Windows itself says about this user: the known folders (not the variables a step
 * may pass through), or an installation: the uninstall entries for its `uninstaller`, and only
 * when asked, as that opens files, the Start menu shortcuts to `executable` and `signatures`.
 */
function inspect(subject, paths = {}) {
  const script =
    subject === "folders"
      ? "[pscustomobject]@{ localAppData = [Environment]::GetFolderPath('LocalApplicationData'); " +
        "appData = [Environment]::GetFolderPath('ApplicationData') }"
      : [
          "$uninstallKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'",
          "$entries = [object[]]@(Get-ChildItem -LiteralPath $uninstallKey -ErrorAction SilentlyContinue | " +
            "ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue } | " +
            "Where-Object { ([string]$_.UninstallString).StartsWith([char]34 + $env:OPENSTEER_SMOKE_UNINSTALLER + [char]34, [StringComparison]::OrdinalIgnoreCase) } | " +
            "ForEach-Object { [pscustomobject]@{ displayName = [string]$_.DisplayName; " +
            "displayVersion = [string]$_.DisplayVersion; quietUninstallString = [string]$_.QuietUninstallString } })",
          "$shortcuts = @()",
          ...(paths.executable
            ? [
                "$shell = New-Object -ComObject WScript.Shell",
                "$shortcuts = [string[]]@(Get-ChildItem -LiteralPath ([Environment]::GetFolderPath('Programs')) -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | " +
                  "Where-Object { try { [string]::Equals($shell.CreateShortcut($_.FullName).TargetPath, $env:OPENSTEER_SMOKE_EXECUTABLE, [StringComparison]::OrdinalIgnoreCase) } catch { $false } } | " +
                  "ForEach-Object { $_.FullName })",
              ]
            : []),
          "$signatures = [ordered]@{}",
          ...(paths.signatures
            ? [
                "foreach ($file in @($env:OPENSTEER_SMOKE_EXECUTABLE, $env:OPENSTEER_SMOKE_UNINSTALLER)) { " +
                  "if (Test-Path -LiteralPath $file -ErrorAction SilentlyContinue) { $signatures[[IO.Path]::GetFileName($file)] = [string](Get-AuthenticodeSignature -LiteralPath $file).Status } }",
              ]
            : []),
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
