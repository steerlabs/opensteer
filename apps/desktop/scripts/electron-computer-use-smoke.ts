import { smokeDesktopDownloads } from "./test-support/smoke-downloads.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  app,
  BrowserWindow,
  ipcMain,
  nativeImage,
  protocol,
  screen,
  session,
  systemPreferences,
} from "electron";
import { z } from "zod";
import type { MacPermission } from "@opensteer/core";
import type { ComputerUsePermissions } from "@opensteer/protocol";
import { installDesktopAppProtocol, registerDesktopAppScheme } from "../src/app/app-protocol.js";
import { configureDesktopSession, desktopWebPreferences } from "../src/app/electron-window.js";
import { DesktopAppOriginPolicy } from "../src/app/navigation-policy.js";
import { registerDesktopBridge } from "../src/bridge/registration.js";
import { DevicePermissions } from "../src/permissions/device-permissions.js";
import { PermissionGuideWindow } from "../src/permissions/permission-guide-window.js";
import { PermissionGuide } from "../src/permissions/permission-guide.js";
import type { SystemSettingsView } from "../src/permissions/system-settings.js";
import {
  runPasswordsMacJourney,
  stopPasswordsMacProcesses,
} from "./test-support/passwords-mac-journey.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

installSmokeGuard("computer-use", 360000);

const smokeDownloads = smokeDesktopDownloads();

// A separate profile, simulated permissions and a simulated System Settings keep the smoke away
// from the person's saved deployments, app data and macOS permissions.
const profile = mkdtempSync(path.join(tmpdir(), "opensteer-consent-smoke-"));
app.setPath("userData", profile);
registerDesktopAppScheme(protocol);
const liveness = setInterval(() => undefined, 1_000);
const watchdog = setTimeout(() => {
  process.stderr.write("Computer use Electron smoke exceeded 90 seconds.\n");
  finish(1);
}, 90_000);
app.on("window-all-closed", () => undefined);
void run().then(
  () => finish(0),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    finish(1);
  },
);

function finish(code: number): void {
  stopPasswordsMacProcesses();
  clearInterval(liveness);
  clearTimeout(watchdog);
  // This also covers setup failures before run's own cleanup, and the watchdog.
  try {
    if (app.isReady()) for (const window of BrowserWindow.getAllWindows()) window.destroy();
    rmSync(profile, { recursive: true, force: true });
  } catch (error) {
    process.stderr.write(`Consent smoke cleanup failed: ${String(error)}\n`);
    code = 1;
  }
  if (code === 0) process.stdout.write("electron-computer-use-smoke.passed\n");
  app.exit(code);
}

async function run(): Promise<void> {
  await app.whenReady();
  await runPasswordsMacJourney();
  const bridgeToken = randomBytes(32).toString("base64url");
  const preferences = desktopWebPreferences(
    { mode: "production" },
    bridgeToken,
    path.resolve("dist/preload.cjs"),
  );
  const uninstallProtocol = installDesktopAppProtocol(protocol, path.resolve("dist/web"));
  configureDesktopSession(
    session.defaultSession,
    new DesktopAppOriginPolicy(),
    null,
    smokeDownloads,
  );
  const screenshots = path.join(
    process.env.OPENSTEER_JOURNEY_OUT ?? tmpdir(),
    "opensteer-consent-smoke-screenshots",
  );
  await mkdir(screenshots, { recursive: true });
  try {
    await dragJourney(guideFixture(bridgeToken, preferences, false), screenshots);
    await overrideJourney(guideFixture(bridgeToken, preferences, true), screenshots);
    process.stdout.write(`The permission guide passed. Screenshots: ${screenshots}\n`);
  } finally {
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    uninstallProtocol();
  }
}

/**
 * The real guide, its real windows and the real bridge, over permissions and a System Settings the
 * journey decides.
 */
function guideFixture(
  bridgeToken: string,
  webPreferences: Electron.WebPreferences,
  asksHowMuch: boolean,
) {
  let held: ComputerUsePermissions = { accessibility: "denied", screenRecording: "denied" };
  const helperAppPath = path.join(profile, "Opensteer Computer Use.app");
  const settings: MacPermission[] = [];
  const asked: string[] = [];
  const drags: string[] = [];
  const opened: BrowserWindow[] = [];
  let tell: (view: SystemSettingsView) => void = () => undefined;
  let watching = 0;
  const notHeldHere = async (): Promise<never> => {
    throw new Error("The journey turns on Computer Use alone");
  };
  const permissions = new DevicePermissions({
    announce: () => undefined,
    asksHowMuch,
    computerUse: {
      ask: async () => held,
      off: async () => null,
      read: async () => held,
      request: async (pane) => {
        asked.push(pane);
        return held;
      },
    },
    fullDiskAccess: notHeldHere,
    platform: "darwin",
    pluginApps: {
      permissions: notHeldHere,
      recheck: () => undefined,
      request: notHeldHere,
      state: notHeldHere,
    },
  });
  const guideWindow = new PermissionGuideWindow({
    onClosed: () => guide.close(),
    returnToSettings: () => undefined,
    screen,
    systemPreferences,
    webPreferences,
    windowFactory: (options) => {
      const window = new BrowserWindow(options);
      // A real drag needs a person's pointer; the journey records what main would drag instead.
      window.webContents.startDrag = (item) => {
        drags.push(String(item.file));
      };
      opened.push(window);
      return window;
    },
  });
  const guide: PermissionGuide = new PermissionGuide({
    app: async () => ({ file: helperAppPath, name: "Opensteer Computer Use" }),
    asksHowMuch,
    finished: () => undefined,
    icon: async () => null,
    openSettings: async (permission) => {
      settings.push(permission);
    },
    permissions,
    watch: ({ changed }) => {
      watching += 1;
      tell = changed;
      return {
        stop: () => {
          watching -= 1;
        },
      };
    },
    window: guideWindow,
  });
  // The actual IPC handlers; unrelated desktop services fail if the guide
  // unexpectedly starts depending on them.
  const unused = (): never => {
    throw new Error("The permission guide used an unrelated desktop service");
  };
  const subscribe = () => () => undefined;
  const unregisterBridge = registerDesktopBridge({
    downloads: smokeDownloads,
    localVisibility: { getSnapshot: () => true, subscribe: () => () => undefined },
    access: {
      addDirect: unused,
      addThisMac: unused,
      cancel: unused,
      checkDeployments: unused,
      connectPrivate: unused,
      createPersonalDeployment: unused,
      linkPersonal: unused,
      reauthorize: unused,
      refreshDirectory: unused,
      reopenSignIn: unused,
      retry: unused,
      select: unused,
      signIn: unused,
      signInLink: unused,
      signOut: unused,
      snapshot: unused,
      subscribe,
      unlinkPersonal: unused,
    },
    agentPhone: { chooseUsbDevice: unused, readArtifact: unused },
    bridgeToken,
    computerUse: { onActivationError: () => undefined },
    permissions: {
      read: () => permissions.read(),
      subscribe: (listener) => permissions.subscribe(listener),
      turnOn: (wanted) => guide.turnOn(wanted),
      guide: {
        close: () => guide.close(),
        current: () => guide.current(),
        dragIcon: async () => nativeImage.createFromPath(path.resolve("dist/web/computer-use.png")),
        dragItem: () => {
          guideWindow.dragged();
          return guide.dragItem();
        },
        fit: (height) => guideWindow.fit(height),
        shows: (contents) => guideWindow.shows(contents),
        subscribe: (listener) => guide.subscribe(listener),
      },
    },
    passwords: {
      open: unused,
      status: unused,
      subscribe,
    },
    hostTransport: {
      cancelRequest: unused,
      closeSocketsForOwner: unused,
      closeWebSocket: unused,
      current: unused,
      integrationAuthorizationOrigin: unused,
      openMediaPort: unused,
      openWebSocket: unused,
      sendWebSocket: unused,
    },
    ipcMain,
    notifications: { openSettings: unused },
    tailscale: { share: unused, status: unused },
    portal: { openAuthorization: unused, openExternal: unused, pickFolder: unused },
    runner: {
      prepareDeviceSetup: () => {
        throw new Error("Device setup is unavailable in this fixture");
      },
      accountSignOutPreview: async () => [],
      setUpDevice: unused,
      presenceSigner: unused,
      leaveDeployment: unused,
      retryDeviceConnection: unused,
      recheckEngines: unused,
      status: unused,
      subscribe,
    },
  });
  const { workArea } = screen.getPrimaryDisplay();
  const frame = { x: workArea.x + 40, y: workArea.y + 40, width: 715, height: 560 };
  return {
    asked,
    /** The window the person reads. */
    card: () => {
      const window = opened.find((candidate) => !candidate.isDestroyed());
      assert(window, "The guide has a window");
      return window;
    },
    close: () => {
      guide.close();
      unregisterBridge();
    },
    /** The move it draws into the list, while it draws it. */
    drag: () => opened.filter((candidate) => !candidate.isDestroyed())[1],
    drags,
    frame,
    grant: (granted: Partial<ComputerUsePermissions>) => {
      held = { ...held, ...granted };
    },
    guide,
    isOpen: () => opened.some((window) => !window.isDestroyed()),
    isOver: () => opened.every((window) => window.isDestroyed()) && watching === 0,
    /** System Settings as it now stands. */
    see: (view: Partial<SystemSettingsView> = {}) =>
      tell({
        asking: false,
        away: false,
        open: true,
        picker: null,
        sheets: [],
        window: frame,
        ...view,
      }),
    settings,
  };
}

type GuideFixture = ReturnType<typeof guideFixture>;

/** Up to macOS 27.2: drag the app into each list, and nothing else. */
async function dragJourney(mac: GuideFixture, screenshots: string): Promise<void> {
  try {
    await mac.guide.turnOn(["screen-recording", "accessibility"]);
    await until(() => mac.settings.length === 1, "System Settings");
    mac.see();
    await reads(mac, "Drag this icon into the list");
    assert.deepEqual(mac.settings, ["screen-recording"], "One page opens, for the first of them");
    assert.deepEqual(mac.asked, [], "macOS is asked nothing when its page is enough");
    const card = mac.card();
    await fits(card);
    const { x, y } = card.getBounds();
    assert.deepEqual(
      { x, y },
      { x: mac.frame.x + mac.frame.width, y: mac.frame.y + 28 },
      "It stands right of System Settings",
    );
    await until(() => mac.drag()?.isVisible() === true, "the way into the list");
    await capture(card, screenshots, "drag");

    await card.webContents.executeJavaScript(
      "document.querySelector('.permission-guide__app').dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true }))",
    );
    await until(() => mac.drags.length === 1, "the app dragged");
    assert.equal(path.basename(mac.drags[0] ?? ""), "Opensteer Computer Use.app");
    assert.equal(mac.drag()?.isVisible(), false, "Nothing shows the way once the app is in hand");

    mac.see({ away: true });
    assert.equal(card.isVisible(), false, "It steps aside for another app");
    mac.see();
    assert.equal(card.isVisible(), true);

    mac.grant({ screenRecording: "granted" });
    await reads(mac, "One more to go");
    await capture(card, screenshots, "one-more");
    await until(() => mac.settings.length === 2, "the next page");
    assert.deepEqual(mac.settings, ["screen-recording", "accessibility"]);
    await reads(mac, "Drag this icon into the list");
    assert.equal(mac.card(), card, "One window goes through them all");

    mac.grant({ accessibility: "granted" });
    await reads(mac, "Computer Use is on");
    await capture(card, screenshots, "done");
    await until(mac.isOver, "the guide closes itself");

    // Not now: the person's own close, from the page.
    mac.grant({ accessibility: "denied" });
    await mac.guide.turnOn(["screen-recording", "accessibility"]);
    await until(() => mac.settings.length === 3, "only what is off");
    assert.equal(mac.settings[2], "accessibility");
    mac.see();
    await reads(mac, "Drag this icon into the list");
    await click(mac.card(), ".permission-guide__close");
    await until(mac.isOver, "not now");
    assert.equal(mac.settings.length, 3, "Nothing opens again by itself");
  } finally {
    mac.close();
  }
}

/** From macOS 27.3: what macOS's own sheets ask is what the guide says. */
async function overrideJourney(mac: GuideFixture, screenshots: string): Promise<void> {
  try {
    await mac.guide.turnOn(["accessibility"]);
    await until(() => mac.settings.length === 1, "System Settings");
    assert.deepEqual(mac.asked, ["accessibility"], "Asking is what lists the app there");
    const sheet = { x: mac.frame.x + 90, y: mac.frame.y + 60, width: 540 };
    for (const [name, title, sheets] of [
      ["add", "Click + under the list", []],
      ["allow", "Click Override System Protections", [{ ...sheet, height: 420 }]],
      ["confirm", "Click every red OK", [{ ...sheet, height: 620 }]],
    ] as const) {
      mac.see({ sheets });
      await reads(mac, title);
      await fits(mac.card());
      await capture(mac.card(), screenshots, name);
    }
    mac.grant({ accessibility: "granted" });
    await reads(mac, "Computer Use is on");
    await until(mac.isOver, "the guide closes itself");

    mac.grant({ accessibility: "denied" });
    await mac.guide.turnOn(["accessibility"]);
    await until(() => mac.settings.length === 2, "System Settings again");
    mac.see();
    await reads(mac, "Click + under the list");
    mac.see({ open: false, window: null });
    assert.equal(mac.isOver(), true, "Closing System Settings is not now");
  } finally {
    mac.close();
  }
}

async function until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(25);
  }
}

/** The guide is on screen with this as what to do. */
async function reads(mac: GuideFixture, title: string): Promise<void> {
  await until(async () => {
    if (!mac.isOpen()) return false;
    const window = mac.card();
    return (
      window.isVisible() &&
      !window.webContents.isLoading() &&
      (await window.webContents.executeJavaScript(
        "document.querySelector('.permission-guide h1')?.textContent ?? null",
      )) === title
    );
  }, title);
}

/** The window is as tall as its card and the shadow around it, with nothing cut. */
async function fits(window: BrowserWindow): Promise<void> {
  await until(
    async () =>
      Boolean(
        await window.webContents.executeJavaScript(`(() => {
          const card = document.querySelector(".permission-guide");
          const { bottom, left, right, top } = card.getBoundingClientRect();
          const below = parseFloat(getComputedStyle(card).marginBottom);
          return top >= 0 && left >= 0 && right <= innerWidth &&
            Math.abs(bottom + below - innerHeight) <= 1 && card.scrollHeight <= card.clientHeight;
        })()`),
      ),
    "the window to fit its card",
  );
}

async function capture(window: BrowserWindow, screenshots: string, name: string): Promise<void> {
  // The looping pictures never settle, so only what ends is waited for.
  await until(
    async () =>
      Boolean(
        await window.webContents.executeJavaScript(
          "document.getAnimations().every((animation) => animation.playState !== 'running' || animation.effect?.getComputedTiming().iterations === Infinity)",
        ),
      ),
    `${name} to settle`,
  );
  await writeFile(
    path.join(screenshots, `guide-${name}.png`),
    (await window.webContents.capturePage()).toPNG(),
  );
}

async function click(window: BrowserWindow, selector: string): Promise<void> {
  const point = z.object({ x: z.number(), y: z.number() }).parse(
    await window.webContents.executeJavaScript(`(() => {
    const bounds = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
  })()`),
  );
  window.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
  window.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
}
