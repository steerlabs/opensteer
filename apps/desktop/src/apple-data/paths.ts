import { homedir } from "node:os";
import path from "node:path";

/** The one name macOS shows for the helper, in the Finder and beside each grant. */
export const appleDataHelperAppName = "Opensteer Apple Data.app";
export const appleDataHelperExecutableName = "Opensteer Apple Data";

/**
 * A development build is its own app to macOS, with its own grants and folder,
 * so it never meets the installed Opensteer's.
 */
export function appleDataHelperBundleId(development: boolean): string {
  return development ? "com.opensteer.data.dev" : "com.opensteer.data";
}

export function appleDataHelperRoot(development: boolean, homeDirectory = homedir()): string {
  return path.join(
    homeDirectory,
    "Library",
    "Application Support",
    "Opensteer",
    development ? "Apple Data (Development)" : "Apple Data",
  );
}

export function appleDataHelperAppPath(development: boolean, homeDirectory?: string): string {
  return path.join(appleDataHelperRoot(development, homeDirectory), appleDataHelperAppName);
}

export function appleDataHelperSocketPath(development: boolean, homeDirectory?: string): string {
  return path.join(appleDataHelperRoot(development, homeDirectory), "ipc.sock");
}

export function appleDataHelperLockPath(development: boolean, homeDirectory?: string): string {
  return path.join(appleDataHelperRoot(development, homeDirectory), "lifecycle.lock");
}

export function bundledAppleDataHelperPath(input: {
  readonly developmentRoot: string;
  readonly packaged: boolean;
  readonly resourcesPath: string | undefined;
}): string {
  if (input.packaged) {
    if (!input.resourcesPath) {
      throw new Error("A packaged desktop app must know its resources directory.");
    }
    return path.join(input.resourcesPath, "apple-data", appleDataHelperAppName);
  }
  return path.join(
    input.developmentRoot,
    "apps",
    "desktop",
    "native",
    "apple-data-helper",
    "dist",
    appleDataHelperAppName,
  );
}

export const appleDataHelperNotBuiltMessage =
  "Opensteer Apple Data is not built; run pnpm --filter desktop build:apple-data-helper.";
