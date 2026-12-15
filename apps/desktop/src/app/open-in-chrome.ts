import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopOpenInChromeResult } from "@opensteer/protocol/desktop";
import { chromiumExecutable, launchChromium } from "./external-browsers.js";

const execute = promisify(execFile);

/** Google Chrome, by the identity macOS knows it by, wherever it is installed. */
export const chromeBundleIdentifier = "com.google.Chrome";

export type OpenCommand = (file: string, args: readonly string[]) => Promise<unknown>;

/** Open Chrome by bundle identifier on macOS and by executable on Windows and Linux. */
export async function openInChrome(
  url: string,
  run?: OpenCommand,
  platform: NodeJS.Platform = process.platform,
): Promise<DesktopOpenInChromeResult> {
  try {
    if (platform === "darwin") {
      await (run ?? execute)("/usr/bin/open", ["-b", chromeBundleIdentifier, url]);
    } else {
      const executable =
        chromiumExecutable("chrome", platform) ?? chromiumExecutable("chromium", platform);
      if (!executable) return { opened: false, reason: "chrome-not-installed" };
      await (run ?? launchChromium)(executable, [url]);
    }
    return { opened: true };
  } catch {
    return { opened: false, reason: "chrome-not-installed" };
  }
}
