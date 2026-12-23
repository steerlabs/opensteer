// Real Squirrel.Mac and ShipIt. Run in a logged-in macOS session. Pass one or
// more scenario names to limit the run. The mid-install test can show dialogs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "tsup";
import config from "./tsup.electron-update-install.config.js";

assert.equal(process.platform, "darwin");
delete process.env.ELECTRON_RUN_AS_NODE;
const scenarios = [
  "normal",
  "mid",
  "collision",
  "stay",
  "deadline",
  "corrupt",
  "cancel",
  "hide-control",
  "retry",
  "missing",
  "kill",
  "bootout",
  "term-idle",
  "term-quit",
  "term",
  "terminate",
  "double",
  "hidden",
  "quit-prepare",
  "quit-race",
  "second",
];
const selected = process.argv.slice(2);
for (const name of selected) assert(scenarios.includes(name), name);
const electron: string = createRequire(import.meta.url)("electron");
const library = path.join(homedir(), "Library");
const v1 = "1.0.0",
  v2 = "2.0.0";
const lsregister =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const run = (cmd: string, ...args: string[]) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    timeout: 180000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    interrupted = true;
  });
interface Row {
  event: string;
  at: number;
  pid: number;
  version: string;
  visible: boolean;
  destroyed: boolean;
  born?: number | null;
  preparing?: boolean;
  notAppliedVersion?: string;
  message?: string;
  reason?: string;
  hidden?: boolean;
  waiters?: number[];
}

async function trial(name: string, out: string) {
  const start = Date.now();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "update-install-")));
  const id =
    "dev.opensteer.update-install." +
    process.pid +
    "-" +
    path.basename(root).slice(-6).toLowerCase();
  const job = id + ".ShipIt";
  const label = "gui/" + process.getuid!() + "/" + job;
  const cache = path.join(library, "Caches", job);
  const bundle = path.join(root, "Update Smoke.app");
  const zip = path.join(root, "update.zip");
  const events = path.join(root, "events");
  const rows = (): Row[] =>
    read(events)
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  const waiters = () =>
    rows()
      .flatMap((r) => r.waiters ?? [])
      .filter(alive);
  const shipLog = () =>
    read(path.join(cache, "ShipIt_stderr.log")) + read(path.join(cache, "ShipIt_stdout.log"));
  const jobInfo = () => {
    const result = spawnSync("/bin/launchctl", ["list", job], { encoding: "utf8", timeout: 5000 });
    if (result.error) throw result.error;
    if (result.status !== 0) assert.match(result.stderr, /Could not find service/u);
    return result.stdout;
  };
  let worker: number | null = null;
  const installer = () => {
    const pid = Number(/"PID" = (\d+);/u.exec(jobInfo())?.[1]) || null;
    if (pid) worker = pid;
    return pid;
  };
  const bootout = () => run("/bin/launchctl", "bootout", label);
  const disk = () =>
    run(
      "/usr/libexec/PlistBuddy",
      "-c",
      "Print :CFBundleShortVersionString",
      path.join(bundle, "Contents/Info.plist"),
    );
  const open = () => run("/usr/bin/open", "-g", bundle);
  const send = (pid: number, action: string) => {
    writeFileSync(path.join(root, "cmd"), action);
    renameSync(path.join(root, "cmd"), path.join(root, String(pid)));
  };
  let offset = 0;
  async function until<T>(
    description: string,
    condition: () => T,
    timeout = 120000,
  ): Promise<NonNullable<T>> {
    const end = Date.now() + timeout;
    for (;;) {
      if (interrupted) throw Error("interrupted");
      const failed = read(path.join(root, "failure"));
      if (failed) throw Error(failed);
      const value = condition();
      if (value) return value;
      if (Date.now() > end) throw Error("Timed out waiting for " + description);
      await delay(20);
    }
  }
  const event = (key: string, timeout?: number) =>
    until(
      key,
      () => {
        const row = rows()
          .slice(offset)
          .find((r) => r.event === key || r.event === "rejected");
        if (row) assert.equal(row.event, key, row.message ?? "unexpected rejection");
        return row;
      },
      timeout,
    );
  let manifest = "";
  const server = createServer((req, res) => {
    const url = req.url?.split("?")[0];
    if (url === "/latest-mac.yml") return res.end(manifest);
    if (url !== "/update.zip") return res.writeHead(404).end();
    const size = statSync(zip).size;
    const range = /^bytes=(\d+)-(\d*)$/u.exec(req.headers.range ?? "");
    const start = Number(range?.[1] ?? 0),
      end = Number(range?.[2] || size - 1);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Length", end - start + 1);
    if (range) res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${size}` });
    createReadStream(zip, { start, end }).pipe(res);
    return;
  });
  console.log(name, id, root);
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert(address && typeof address !== "string");
    const resources = path.join(bundle, "Contents/Resources");
    const app = path.join(resources, "app");
    const plist = path.join(bundle, "Contents/Info.plist");
    run("cp", "-cR", path.resolve(electron, "../../.."), bundle);
    mkdirSync(app);
    mkdirSync(path.join(root, "data"));
    copyFileSync(path.join(resources, "electron.icns"), path.join(resources, "icon.icns"));
    writeFileSync(
      path.join(resources, "app-update.yml"),
      `provider: generic
url: http://127.0.0.1:${address.port}/
updaterCacheDirName: ${id}-updater
`,
    );
    writeFileSync(
      path.join(app, "bootstrap.cjs"),
      `
const {app,dialog}=require("electron");
app.commandLine.appendSwitch("use-mock-keychain");
app.setPath("userData",${JSON.stringify(path.join(root, "data"))});
app.setPath("sessionData",app.getPath("userData"));
function fail(error){
  require("node:fs").appendFileSync(${JSON.stringify(path.join(root, "failure"))},String(error.stack||error));
  app.exit(2);
}
dialog.showErrorBox=(...args)=>fail(args.join(" "));
process.on("uncaughtException",fail);
import(${JSON.stringify(path.join(out, "electron-update-install-smoke.mjs"))}).catch(fail);
`,
    );
    const edit = (operation: string) => run("/usr/libexec/PlistBuddy", "-c", operation, plist);
    renameSync(
      path.join(bundle, "Contents/MacOS/Electron"),
      path.join(bundle, "Contents/MacOS/UpdateSmoke"),
    );
    edit("Set :CFBundleExecutable UpdateSmoke");
    edit("Set :CFBundleIdentifier " + id);
    edit("Set :CFBundleName " + id);
    edit("Set :CFBundleDisplayName UpdateSmoke");
    edit("Add :LSUIElement bool true");
    function sign(version: string) {
      edit("Set :CFBundleVersion " + version);
      edit("Set :CFBundleShortVersionString " + version);
      writeFileSync(
        path.join(app, "package.json"),
        JSON.stringify({ name: id, version, main: "bootstrap.cjs" }),
      );
      if (version === v2) run("codesign", "--force", "--deep", "-s", "-", bundle);
      run("codesign", "--force", "-s", "-", '-r=designated => identifier "' + id + '"', bundle);
    }
    // Zip v2 before signing v1 at the same path, so Launch Services can
    // never select another registered copy with this identifier.
    const control = name === "term-idle" || name === "term-quit";
    const collision = name === "collision" || name === "stay";
    const slow = collision || ["mid", "kill", "bootout"].includes(name);
    const files = path.join(resources, "files");
    if (slow) {
      mkdirSync(files);
      for (let i = 0; i < 2500; i++) writeFileSync(path.join(files, String(i)), "x");
    }
    sign(v2);
    if (control || name === "corrupt") writeFileSync(zip, "not a zip");
    else run("ditto", "-c", "-k", "--keepParent", "--zlibCompressionLevel", "0", bundle, zip);
    if (slow) rmSync(files, { recursive: true });
    sign(v1);
    run("codesign", "--verify", "--deep", bundle);
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(zip)) hash.update(chunk);
    const digest = hash.digest("base64");
    manifest = `version: ${v2}
files:
  - url: update.zip
    sha512: ${digest}
    size: ${statSync(zip).size}
path: update.zip
sha512: ${digest}
`;
    console.log(name, "built", Date.now() - start);
    assert.equal(disk(), v1);
    const record = path.join(root, "install.json");
    if (name === "double") {
      // A previous successful handoff left its marker behind.
      writeFileSync(
        record,
        JSON.stringify({ fromVersion: "0.9.0", targetVersion: v1, startedAt: Date.now() }),
      );
    }
    open();
    const first = await event("ready");
    assert.equal(first.version, v1);
    assert(first.visible);
    if (name === "double") {
      await until("stale record removed", () => !existsSync(record), 10000);
      assert(!rows().some((r) => r.notAppliedVersion || r.event === "yielded"));
    }
    if (control) {
      if (name === "term-quit") {
        send(first.pid, name);
        await event("stopping");
      }
      process.kill(first.pid, "SIGTERM");
      await until("control exit", () => !alive(first.pid));
      console.log(
        name,
        "signal reached JS",
        rows().some((r) => r.event === "sigterm"),
      );
      assert.equal(disk(), v1);
      assert.equal(jobInfo(), "");
      assert.equal(shipLog(), "");
      return;
    }
    send(first.pid, "stage");
    await event("staged");
    console.log(name, "downloaded", Date.now() - start);
    offset = rows().length;
    const seen = (key: string) =>
      rows()
        .slice(offset)
        .filter((r) => r.event === key);
    const current = () => rows().slice(offset);
    const assertCancelled = () => {
      const request = JSON.parse(read(path.join(cache, "ShipItState.plist")));
      assert.equal(request.bundleIdentifier, id);
      assert(
        !existsSync(fileURLToPath(request.updateBundleURL)),
        "cancelled bundle remains on disk",
      );
    };
    const assertStayedClosed = async () => {
      await until("installer exit", () => !installer(), 7000);
      // Observe a full launchd throttle interval. A crash can look like a
      // clean exit until launchd retries the job.
      const end = Date.now() + 11000;
      do {
        assert.equal(seen("launch").length, 0, "plain quit reopened the app");
        assert(!installer(), "ShipIt respawned");
        await delay(250);
      } while (Date.now() < end && !interrupted);
      if (interrupted) throw Error("interrupted");
      assert.equal(disk(), v1);
      assert(!existsSync(record), "cancelled install record survived exit");
      assert(!existsSync(path.join(root, "hidden.json")));
      assert.equal(seen("launch").length, 0);
      assert.doesNotMatch(
        shipLog(),
        /Installation completed successfully|Moving bundle from|Aborting update attempt/u,
      );
      if (name === "quit-prepare") {
        assert.doesNotMatch(shipLog(), /Beginning installation/u);
        if (existsSync(path.join(cache, "ShipItState.plist"))) assertCancelled();
      } else if (name !== "corrupt") assert.match(shipLog(), /no longer exists, aborting update/iu);
    };
    const assertPreparing = (events: Row[]) => {
      assert(events.some((r) => r.preparing));
      for (const r of events) {
        assert(
          !r.event.startsWith("desktop.shutdown.") &&
            !["destroy", "closed", "exit"].includes(r.event),
          r.event,
        );
        // macOS sends hide/show notifications when other windows cover
        // the app. A hidden window itself reports isVisible() === false.
        if (name !== "hidden")
          assert(r.visible && !r.destroyed, "window not visible at " + r.event);
      }
    };
    const assertOpen = () => {
      assert(alive(first.pid));
      assert.equal(disk(), v1);
      if (name === "hide-control") {
        assert(current().some((r) => r.event === "hide" && !r.visible));
        assert.throws(() => assertPreparing(current()), /window not visible at hide/u);
        console.log("Negative control caught a real hide during preparation");
      } else assertPreparing(current());
      if (name !== "corrupt") assertCancelled();
      console.log(name, "cancelled", { registered: !!jobInfo(), pid: installer() });
      assert(!existsSync(record));
      assert.doesNotMatch(shipLog(), /Beginning installation|Aborting update attempt/u);
    };
    const quit = async (pid: number) => {
      send(pid, "quit");
      await until("quit", () => !alive(pid));
      assert(rows().some((r) => r.event === "exit" && r.pid === pid));
    };
    send(first.pid, name === "retry" ? "cancel" : name);
    if (["corrupt", "cancel", "hide-control", "retry"].includes(name)) {
      const rejection = await event("rejected", 330000);
      assert.equal(rejection.visible, name !== "hide-control");
      if (name === "corrupt") {
        assert.equal(seen("desktop.update.prepare-failed").length, 1);
        assert.equal(seen("desktop.update.prepared").length, 0);
        assert(current().some((r) => r.notAppliedVersion === v2));
      } else {
        assert.match(rejection.message ?? "", /Agent work started/u);
        assert.equal(seen("desktop.update.prepared").length, 1);
      }
      assert(current().some((r) => r.preparing === false));
      assertOpen();
      if (name !== "retry") {
        await quit(first.pid);
        await assertStayedClosed();
        return;
      }
      offset = rows().length;
      send(first.pid, "retry");
    }
    if (name === "quit-prepare") {
      // Squirrel made the staging directory and is processing the archive.
      // Quit before it signals that preparation is complete.
      await until("Squirrel staging", () => {
        assert(!seen("desktop.update.prepared").length, "missed preparation");
        return existsSync(cache) && readdirSync(cache).some((file) => file.startsWith("update."));
      });
      assert(current().some((r) => r.preparing && r.visible));
      await quit(first.pid);
      const started = current().findIndex((r) => r.event === "desktop.shutdown.started");
      assert(started >= 0);
      assertPreparing(current().slice(0, started));
      assert(
        !current()
          .slice(0, started)
          .some((r) => r.event === "desktop.update.prepared"),
      );
      assert.equal(seen("native-quit").length, 0);
      await assertStayedClosed();
      return;
    }
    const prepared = await event("desktop.update.prepared", 330000);
    const before = current().slice(0, current().findIndex((r) => r.event === prepared.event) + 1);
    assertPreparing(before);
    if (name === "missing") {
      await event("stopping");
      const pid = await until("ShipIt waiting", installer);
      bootout();
      await until("job gone", () => !alive(pid) && !jobInfo());
      assert(alive(first.pid));
      send(first.pid, "release");
    }
    if (name === "terminate") {
      await event("stopping");
      await until("waiting ShipIt", installer);
      send(first.pid, "terminate-now");
    }
    if (name === "term") {
      await event("stopping");
      await until("waiting ShipIt", installer);
      process.kill(first.pid, "SIGTERM");
    }
    if (name === "quit-race" || name === "second") {
      await event("last-check");
      await until("waiting ShipIt", installer);
      if (name === "second") {
        // A second copy beside one that is still open: nothing may bring the app back once the
        // open one calls the update off and quits.
        run("/usr/bin/open", "-g", "-n", bundle);
        const second = await event("already-open");
        assert.deepEqual(second.waiters, []);
        await until("second copy gone", () => !alive(second.pid));
        await event("second-instance");
        assert.equal(seen("yielded").length, 0);
        assert(alive(first.pid));
        offset = rows().length;
      }
      send(first.pid, "quit");
    }
    if (name === "term") {
      await until("term process gone", () => !alive(first.pid));
      await until("installer exit", () => !installer());
      if (!seen("sigterm").length) {
        // Chromium may terminate without delivering SIGTERM to JavaScript.
        // ShipIt may finish. Require an intact, launchable copy either way.
        const installed = disk();
        assert([v1, v2].includes(installed));
        run("codesign", "--verify", "--deep", bundle);
        assert.doesNotMatch(shipLog(), /Aborting update attempt/u);
        if (installed === v2) assert.match(shipLog(), /Installation completed successfully/u);
        open();
        const relaunched = await event("ready");
        assert.equal(relaunched.version, installed);
        assert(relaunched.visible && alive(relaunched.pid));
        assert.equal(seen("yielded").length, 0);
        await quit(relaunched.pid);
        return;
      }
      assert.equal(disk(), v1, "A handled SIGTERM installed an update");
      assert(seen("exit").length, "SIGTERM bypassed orderly shutdown");
    }
    const exited = await event("exit");
    await until("first process gone", () => !alive(first.pid));
    if (["term", "terminate", "quit-race", "second"].includes(name)) {
      if (name === "term" || name === "terminate")
        assert.equal(seen("desktop.shutdown.update-skipped").length, 1);
      await assertStayedClosed();
      return;
    }
    assert.equal(exited.waiters?.length, 1, "expected a fallback reopen command");
    if (name === "deadline") {
      assert.equal(seen("desktop.shutdown.deadline").length, 1);
      assert.equal(seen("native-quit").length, 0);
    } else assert.equal(seen("native-quit").length, 1);
    const failedInstall = name === "bootout" || name === "missing";
    const attempts = () => shipLog().match(/Detected this as an install request/gu)?.length ?? 0;
    const aborts = () => shipLog().match(/Aborting update attempt/gu)?.length ?? 0;
    if (slow) {
      await until("installation in progress", () => shipLog().includes("Beginning installation"));
      const pid = installer();
      assert(pid && alive(pid));
      assert.equal(disk(), v1);
      if (collision) {
        writeFileSync(path.join(root, "old-copy"), name);
        run("/usr/bin/open", "-g", "-n", bundle);
        const old = await event(name === "stay" ? "ready" : "holding");
        assert.equal(old.version, v1);
        await until("ShipIt refusing the running copy", () => {
          assert(alive(old.pid));
          assert.doesNotMatch(shipLog(), /Installation completed successfully/u);
          return aborts() === 1;
        });
        console.log(name, "collision", Date.now() - start);
        if (name === "stay") {
          await until("waiter and installer done", () => !installer() && !waiters().length);
          const end = Date.now() + 11000;
          do {
            assert(alive(old.pid));
            assert(!installer());
            assert.equal(attempts(), 1, "ShipIt retried while the old app was running");
            await delay(250);
          } while (Date.now() < end && !interrupted);
          assert(!interrupted);
          send(old.pid, "inspect");
          const inspected = await event("inspected");
          assert(inspected.visible && inspected.pid === old.pid);
          assert.equal(seen("launch").length, 1);
          assert.equal(disk(), v1);
          assert.equal(aborts(), 1);
          await quit(old.pid);
          return;
        }
        send(old.pid, "release");
        await until("held copy gone", () => !alive(old.pid));
      } else if (name === "kill" || name === "bootout") {
        if (name === "kill") process.kill(pid, "SIGKILL");
        else {
          // ShipIt can finish the swap during launchd’s SIGTERM grace
          // period. Simulate a stuck installer, then let launchd remove it.
          process.kill(pid, "SIGSTOP");
          bootout();
        }
        await until("ShipIt died", () => !alive(pid));
        open();
      } else {
        for (let i = 0; i < 2; i++) {
          assert(alive(pid));
          const at = Date.now();
          // Each click needs a distinct process, even while Launch Services
          // is still retiring the previous application instance.
          run("/usr/bin/open", "-g", "-n", bundle);
          const launch = await until("old launch", () => seen("launch")[i]);
          assert.equal(launch.version, v1);
          await until("old launch gone", () => !alive(launch.pid));
          assert(alive(pid), "ShipIt exited while the old copy was running");
          assert(launch.born);
          console.log("yield", launch.pid, {
            openToExitMs: Date.now() - at,
            processToExitMs: Date.now() - launch.born,
          });
          assert(seen("yielded").some((r) => r.pid === launch.pid && r.waiters?.length === 1));
          assert(!seen("ready").some((r) => r.pid === launch.pid));
        }
      }
    }
    if (name === "retry" && !jobInfo() && !shipLog())
      assert.fail("No ShipIt job or installer output after retry exited on " + disk());
    const second = await until(
      "relaunch",
      () => {
        assert(aborts() <= (collision ? 1 : 0), "Unexpected ShipIt abort");
        assert(attempts() <= 2, "Installer is looping");
        return seen("ready")[0];
      },
      240000,
    );
    await until("all reopen commands finished", () => waiters().length === 0);
    assert.equal(seen("ready").length, 1);
    const expected = failedInstall ? v1 : v2;
    assert.equal(second.version, expected);
    assert.equal(disk(), expected);
    assert(alive(second.pid));
    assert.equal(second.hidden, name === "hidden");
    if (name === "hidden") {
      // Observe activation events even if the waiter exits before the
      // second instance has received its Apple event.
      send(second.pid, "inspect");
      const inspected = await event("inspected");
      assert(!inspected.visible);
      assert(
        !current().some((r) => r.pid === second.pid && ["show", "activate"].includes(r.event)),
      );
    }
    assert.equal(second.visible, name !== "hidden");
    assert.equal(seen("desktop.update.prepared").length, 1);
    assert.equal(seen("desktop.shutdown.started").length, 1);
    assert.equal(aborts(), collision ? 1 : 0);
    if (collision || name === "kill") {
      assert.equal(attempts(), 2, "expected exactly one retry");
      assert(!seen("ready").some((r) => r.version === v1));
      if (name === "kill") assert.match(shipLog(), /Resuming installation attempt 2/u);
    }
    if (failedInstall) {
      const state = await until(
        "immediate not applied",
        () => current().find((r) => r.pid === second.pid && r.notAppliedVersion === v2),
        10000,
      );
      console.log(name, "notAppliedMsFromReady", state.at - second.at);
      assert(state.at - second.at < 10000);
      assert.equal(seen("yielded").length, 0);
      assert.doesNotMatch(shipLog(), /Installation completed successfully/u);
    } else {
      assert.match(shipLog(), /Installation completed successfully/u);
      assert(!current().some((r) => r.pid === second.pid && r.notAppliedVersion));
      assert(!existsSync(path.join(root, "hidden.json")));
      await until("consumption of install record", () => !existsSync(record), 10000);
    }
    console.log(name, { gapMs: second.at - exited.at });
    await quit(second.pid);
  } finally {
    server.close();
    server.closeAllConnections();
    try {
      console.log(
        name,
        "elapsed",
        Date.now() - start,
        rows()
          .filter(
            (r) =>
              !r.event.includes("step.") &&
              (r.event !== "state" || r.preparing !== undefined || r.notAppliedVersion),
          )
          .map(({ at, pid, event, version, visible, message, notAppliedVersion, reason }) =>
            [
              at - start,
              pid,
              event,
              version,
              visible,
              message ?? reason ?? notAppliedVersion ?? "",
            ].join(" "),
          )
          .join("\n"),
        shipLog()
          .split("\n")
          .filter((l) =>
            /install request|Resuming|no longer exists|Beginning|completed|Aborting|launch request|launched application|quitting|Error/u.test(
              l,
            ),
          )
          .join("\n"),
        "installer",
        installer(),
      );
    } catch (error) {
      console.error("Could not read final diagnostics", error);
    }
    spawnSync("/bin/launchctl", ["bootout", label], { timeout: 10000 });
    for (let i = 0; i < 100 && waiters().length; i++) await delay(50);
    // The SIGSTOP case can leave a stopped worker after bootout.
    // Only consider PIDs recorded from this job or this fixture.
    const owned = new Set([...waiters(), ...rows().map((r) => r.pid)]);
    if (worker) owned.add(worker);
    for (const pid of owned) {
      if (!alive(pid)) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if (alive(pid)) console.error("Unable to stop fixture", pid, error);
      }
    }
    for (let i = 0; i < 100 && [...owned].some(alive); i++) await delay(50);

    if (existsSync(bundle)) spawnSync(lsregister, ["-u", bundle], { timeout: 10000 });
    for (const domain of [id, job]) spawnSync("defaults", ["delete", domain], { timeout: 5000 });
    for (const file of readdirSync(tmpdir()))
      if (file.startsWith(job + "."))
        rmSync(path.join(tmpdir(), file), { recursive: true, force: true });
    for (const folder of [
      "Caches",
      "Preferences",
      "Application Support",
      "Saved Application State",
      "HTTPStorages",
      "WebKit",
    ]) {
      const dir = path.join(library, folder);
      if (existsSync(dir))
        for (const file of readdirSync(dir))
          if (file.startsWith(id)) rmSync(path.join(dir, file), { recursive: true, force: true });
    }
    rmSync(root, { recursive: true, force: true });
  }
}
const out = realpathSync(mkdtempSync(path.join(tmpdir(), "update-build-")));
try {
  await build({ ...config, outDir: out });
  symlinkSync(path.resolve("node_modules"), path.join(out, "node_modules"));
  for (const name of selected.length ? selected : scenarios) {
    try {
      await trial(name, out);
      console.log(name, "PASS");
    } catch (error) {
      console.error(name, "FAIL", error);
      process.exitCode = 1;
    }
    if (interrupted) break;
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
