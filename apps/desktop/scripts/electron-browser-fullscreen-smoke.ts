import { SurfaceLedger } from "@opensteer/browser-runtime-core";
import { BrowserSessionIdSchema } from "@opensteer/protocol";
import { app, BaseWindow, systemPreferences } from "electron";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElectronAppWindow, desktopWindowChromeOptions } from "../src/app/electron-window.js";
import {
  ElectronBrowserLauncher,
  electronPagePresentation,
  type ElectronPagePresentation,
} from "../src/browser/electron-browser-launcher.js";
import { smokeDesktopDownloads } from "./test-support/smoke-downloads.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

installSmokeGuard("fullscreen", 60_000);
assert.equal(process.platform, "darwin", "This smoke requires macOS Spaces");
const profile = mkdtempSync(path.join(tmpdir(), "opensteer-fullscreen-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => undefined);
process.once("exit", () => rmSync(profile, { recursive: true, force: true }));

void run().then(
  () => {
    console.log(JSON.stringify({ event: "electron-browser-fullscreen-smoke.passed" }));
    app.quit();
  },
  (error: unknown) => {
    console.error(error);
    app.exit(1);
  },
);

async function run() {
  await app.whenReady();
  const shell = createElectronAppWindow(
    { backgroundColor: "#080808", show: false, ...desktopWindowChromeOptions("darwin") },
    { sandbox: true },
  );
  await shell.webContents.loadURL("about:blank");
  const focused = once(shell, "focus");
  shell.show();
  await focused;

  // The shell can stay key and full-screen even while macOS slides to a blank Space.
  let changes = 0;
  const observer = systemPreferences.subscribeWorkspaceNotification(
    "NSWorkspaceActiveSpaceDidChangeNotification",
    () => changes++,
  );
  const launcher = new ElectronBrowserLauncher({
    downloads: smokeDesktopDownloads(),
    pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
  });
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000072");
  const initialViewport = { devicePixelRatio: 1, height: 600, width: 800 };
  const browser = await launcher.launch({
    initialViewport,
    partitionKey: `session:${sessionId}`,
    sessionId,
    storage: { kind: "guest" },
  });
  const ledger = new SurfaceLedger(browser.context, { initialViewport });
  const mount = async (page: ElectronPagePresentation) => {
    await new Promise<void>((resolve) =>
      page.mount(shell, { x: 100, y: 60, width: 800, height: 600 }, () => resolve()),
    );
    assert(shell.contentView.children.includes(page.view));
    await page.waitForPaint();
  };
  try {
    await ledger.start();
    const first = ledger.active();
    assert(first);
    const existing = electronPagePresentation(first.page);
    assert(existing);
    const entered = once(shell, "enter-full-screen");
    shell.setFullScreen(true);
    await entered;
    assert.equal(changes, 1, "Entering full screen should change Spaces once");

    await mount(existing);
    const opened = await ledger.openSurface();
    const binding = ledger.binding(opened.id);
    assert(binding);
    const next = electronPagePresentation(binding.page);
    assert(next);

    // Leaving for a Mac app tab unmounts the page. A viewer can still need frames.
    const release = first.cdp.retainRendering?.();
    assert(release);
    try {
      existing.unmount();
      await existing.waitForPaint();
      assert.deepEqual(shell.contentView.children, [shell.appView]);
      const host = BaseWindow.getAllWindows().find((window) =>
        window.contentView.children.includes(existing.view),
      );
      assert(host && host.isVisible(), "The outgoing page must still composite");
      assert.equal(host.getOpacity(), 0);
      await mount(next);
      next.unmount();
      await mount(existing);
    } finally {
      release();
      next.unmount();
      existing.unmount();
    }
    assert(shell.isFullScreen() && shell.isFocused());
    assert.equal(changes, 1, "A tab changed the active macOS Space");
    const left = once(shell, "leave-full-screen");
    shell.setFullScreen(false);
    await left;
    assert.equal(changes, 2, "Expected only full-screen entry and exit");
  } finally {
    systemPreferences.unsubscribeWorkspaceNotification(observer);
    await ledger.close();
    await browser.close();
    shell.destroy();
  }
}
