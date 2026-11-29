import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DesktopExternalBrowserId,
  DesktopInstalledBrowser,
} from "@opensteer/protocol/desktop";

const execFileAsync = promisify(execFile);
const openTimeoutMs = 10_000;

interface BrowserSpec {
  readonly id: DesktopExternalBrowserId;
  readonly name: string;
  readonly bundleId: string;
  readonly macAppNames: readonly string[];
}

const chromiumBrowsers: readonly BrowserSpec[] = [
  { id: "helium", name: "Helium", bundleId: "net.imput.helium", macAppNames: ["Helium.app"] },
  {
    id: "chrome",
    name: "Chrome",
    bundleId: "com.google.Chrome",
    macAppNames: ["Google Chrome.app"],
  },
  { id: "arc", name: "Arc", bundleId: "company.thebrowser.Browser", macAppNames: ["Arc.app"] },
  {
    id: "brave",
    name: "Brave",
    bundleId: "com.brave.Browser",
    macAppNames: ["Brave Browser.app"],
  },
  {
    id: "edge",
    name: "Edge",
    bundleId: "com.microsoft.edgemac",
    macAppNames: ["Microsoft Edge.app"],
  },
  { id: "vivaldi", name: "Vivaldi", bundleId: "com.vivaldi.Vivaldi", macAppNames: ["Vivaldi.app"] },
  {
    id: "chromium",
    name: "Chromium",
    bundleId: "org.chromium.Chromium",
    macAppNames: ["Chromium.app"],
  },
];

function macAppRoots(): readonly string[] {
  return ["/Applications", path.join(os.homedir(), "Applications")];
}

function matchesBundleIdentifier(plistPath: string, expectedBundleId: string): boolean {
  try {
    const raw = readFileSync(plistPath, "utf8");
    if (!raw.startsWith("<?xml")) return true;
    const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/u.exec(
      raw,
    );
    return match?.[1] === expectedBundleId;
  } catch {
    return false;
  }
}

function findMacAppPath(spec: BrowserSpec): string | null {
  for (const root of macAppRoots()) {
    for (const appName of spec.macAppNames) {
      const candidate = path.join(root, appName);
      const plistPath = path.join(candidate, "Contents", "Info.plist");
      if (existsSync(plistPath) && matchesBundleIdentifier(plistPath, spec.bundleId)) {
        return candidate;
      }
    }
  }
  return null;
}

/** Known Chromium browsers installed in standard macOS Applications folders. */
export function listInstalledChromiumBrowsers(
  platform: NodeJS.Platform = process.platform,
): readonly DesktopInstalledBrowser[] {
  if (platform !== "darwin") return [];
  const installed: DesktopInstalledBrowser[] = [];
  for (const spec of chromiumBrowsers) {
    if (findMacAppPath(spec)) installed.push({ id: spec.id, name: spec.name });
  }
  return installed;
}

/**
 * Opens `url` in a specific allowlisted Chromium browser on macOS using its
 * verified bundle identifier. Throws a recoverable error if the requested
 * browser cannot be launched so the caller never silently opens a different one.
 */
export async function openUrlInChromiumBrowser(
  url: string,
  browser: DesktopExternalBrowserId,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const spec = chromiumBrowsers.find((candidate) => candidate.id === browser);
  if (platform !== "darwin" || !spec) {
    throw new Error("Couldn’t open that browser. Copy the link below and open it in Chrome.");
  }
  try {
    await execFileAsync("/usr/bin/open", ["-b", spec.bundleId, url], { timeout: openTimeoutMs });
  } catch {
    throw new Error(`Couldn’t open ${spec.name}. Copy the link below or choose another browser.`);
  }
}
