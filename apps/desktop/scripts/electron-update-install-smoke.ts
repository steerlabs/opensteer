import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { app, autoUpdater, BaseWindow, powerMonitor } from "electron";
import {
  acquireDesktopApplicationLock,
  configureDesktopApplicationPaths,
} from "../src/app/application-paths.js";
import { takeHiddenRelaunch } from "../src/app/background-update.js";
import { DesktopShutdown, desktopShutdownTimeoutMs } from "../src/app/desktop-shutdown.js";
import { DesktopUpdater } from "../src/app/desktop-updater.js";
import {
  MacUpdateInstall,
  readMacAppBundle,
  yieldToMacInstall,
} from "../src/app/mac-update-install.js";
import { updateInstallRequest } from "../src/app/update-install-request.js";

const bundle = readMacAppBundle();
assert(bundle && bundle.identifier.startsWith("dev.opensteer.update-install."));
const root = path.dirname(bundle.path);
const version = app.getVersion();
const installRecordPath = path.join(root, "install.json");
const hiddenRelaunchPath = path.join(root, "hidden.json");
const command = path.join(root, String(process.pid));
let window: BaseWindow | undefined;
const visible = () => !!window && !window.isDestroyed() && window.isVisible();
function log(event: string, fields: object = {}) {
  appendFileSync(
    path.join(root, "events"),
    JSON.stringify({
      at: Date.now(),
      pid: process.pid,
      version,
      event,
      visible: visible(),
      destroyed: window?.isDestroyed() ?? false,
      ...fields,
    }) + "\n",
  );
}

log("launch", { born: process.getCreationTime() });
// Record the actual detached shells so the driver can drain them even on failure.
const children: ChildProcess[] = [];
channel("child_process").subscribe((message) =>
  children.push((message as { process: ChildProcess }).process),
);
const waiters = () =>
  children
    .filter((c) => c.spawnfile === "/bin/sh" && c.spawnargs.includes("opensteer-reopen"))
    .map((c) => c.pid);
app.once("quit", (_, code) => log("exit", { code, waiters: waiters() }));
app.on("window-all-closed", () => {});
assert(app.isPackaged);
const shutdown = new DesktopShutdown({
  application: app,
  power: powerMonitor,
  log,
  hideWindow: () => window?.hide(),
});
process.on("SIGTERM", () => log("sigterm"));
// Only the driver-created old copy gets this fault. A "stay" launch
// represents an old app which does not cooperate with the installer.
const fault = path.join(root, "old-copy");
const oldCopy = existsSync(fault) ? readFileSync(fault, "utf8") : "";
if (oldCopy) unlinkSync(fault);
// As main does, whether or not an installer is at work.
const onlyCopy = () => {
  configureDesktopApplicationPaths(app, path.join(root, "data"));
  return acquireDesktopApplicationLock(app);
};
if (
  oldCopy !== "stay" &&
  yieldToMacInstall({ installRecordPath, currentVersion: version, onlyCopy })
) {
  log("yielded", { waiters: waiters() });
  if (oldCopy === "collision") {
    await app.whenReady();
    log("holding");
    const poll = setInterval(() => {
      if (!existsSync(command)) return;
      assert.equal(readFileSync(command, "utf8"), "release");
      clearInterval(poll);
      app.exit(0);
    }, 10);
  } else app.exit(0);
} else if (!onlyCopy()) {
  log("already-open", { waiters: waiters() });
  app.exit(0);
} else {
  app.on("second-instance", () => log("second-instance"));
  app.isInApplicationsFolder = () => true;
  await app.whenReady();
  let mode = "";
  let release: (() => void) | undefined;
  const macInstall = new MacUpdateInstall({ bundle, log });
  const updater = new DesktopUpdater({
    updates: { owner: "steerlabs", repo: "opensteer", host: "fixture.invalid" },
    installRecordPath,
    macInstall,
    log,
  });
  shutdown.setUpdateRecovery(() => {
    updater.recordInstallFailed();
    app.relaunch();
  });
  shutdown.add({
    component: "fixture",
    step: "stop",
    order: 1,
    timeoutMs: desktopShutdownTimeoutMs,
    stop: (): void | Promise<void> => {
      // A simple never-resolving step times out *before* the global deadline and
      // still hands off. Stall the event loop across the deadline, then let the
      // watchdog run while the next step is pending.
      if (mode === "deadline")
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          desktopShutdownTimeoutMs + 100,
        );
      if (mode === "missing" || mode === "terminate") {
        log("stopping");
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      if (mode === "term" || mode === "term-quit") {
        log("stopping");
        return new Promise<void>((resolve) => process.once("SIGTERM", () => resolve()));
      }
    },
  });
  shutdown.add({
    component: "fixture",
    step: "drain",
    order: 2,
    timeoutMs: 1000,
    stop: (): void | Promise<void> => {
      if (mode === "deadline") return new Promise<void>(() => {});
    },
  });
  const request = updateInstallRequest({
    updater,
    shutdown,
    macInstall,
    windowVisible: visible,
    hiddenRelaunchPath,
    destroyWindows: () => {
      log("destroy");
      for (const w of BaseWindow.getAllWindows()) w.destroy();
    },
    reportNonFatal: (event, error) => log(event, { message: String(error) }),
  });
  autoUpdater.on("before-quit-for-update", () => log("native-quit"));
  let last = "";
  updater.subscribe(({ status, preparing, notAppliedVersion }) => {
    const state = { status, preparing, notAppliedVersion };
    if (last !== JSON.stringify(state)) log("state", state);
    last = JSON.stringify(state);
    if (mode === "hide-control" && preparing) window?.hide();
  });
  updater.start(shutdown.signal);
  const hidden = await takeHiddenRelaunch(hiddenRelaunchPath);
  window = new BaseWindow({
    width: 80,
    height: 50,
    frame: false,
    show: false,
    focusable: false,
    skipTaskbar: true,
  });
  window.on("closed", () => log("closed"));
  window.on("hide", () => log("hide"));
  window.on("show", () => log("show"));
  if (!hidden) window.showInactive();
  log("ready", { hidden });
  app.on("activate", () => log("activate"));
  async function run(action: string) {
    log("command", { action });
    if (action === "terminate-now") {
      shutdown.terminate("system-shutdown");
      return release?.();
    }
    if (action === "inspect") return log("inspected");
    if (action === "release") return release?.();
    if (action === "quit") return app.quit();
    if (action === "stage") {
      await updater.check();
      await updater.download();
      assert.equal(updater.state().status, "downloaded", JSON.stringify(updater.state()));
      log("staged");
      return;
    }
    mode = action;
    if (mode === "term-quit") return app.quit();
    if (mode === "hidden") window?.hide();
    const restart = () =>
      updater.restart(() => {
        if (["cancel", "hide-control", "quit-race", "second"].includes(mode))
          return request(async (handOver) => {
            // The last check in main's background install runs after prepare.
            log("last-check");
            const stillDue = async () =>
              mode === "quit-race" || mode === "second" ? new Promise<boolean>(() => {}) : false;
            if (!(await stillDue()))
              throw new Error("Agent work started before the update could install.");
            await handOver();
          });
        return request();
      });
    await (mode === "double" ? Promise.all([restart(), restart()]) : restart());
  }
  setInterval(() => {
    if (!existsSync(command)) return;
    const action = readFileSync(command, "utf8");
    unlinkSync(command);
    void run(action).catch((error) => log("rejected", { action, message: String(error) }));
  }, 30);
}
