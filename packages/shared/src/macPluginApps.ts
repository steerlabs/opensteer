import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { ensurePrivateDirectory } from "./privateFiles.js";

/**
 * This person's home folder as macOS has it, spelled without a link. An app that macOS starts never
 * sees the `$HOME` of whoever asked for it, so what the two share is not found by it.
 */
export function systemHomeDirectory(): string {
  return realpathSync(userInfo().homedir);
}

/**
 * Where a plugin that is a Mac app lives, for every Opensteer on the Mac alike: the same folders the
 * app finds itself (`PluginAppIdentity` in `packages/mac-plugin-kit`).
 */
export function macPluginAppsFolder(homeDirectory: string = systemHomeDirectory()): string {
  return path.join(homeDirectory, "Library", "Application Support", "Opensteer", "Plugins");
}

/** Everything one plugin keeps on the Mac, its app included. */
export function macPluginAppFolder(bundleId: string, homeDirectory?: string): string {
  return path.join(macPluginAppsFolder(homeDirectory), bundleId);
}

/**
 * Held by whoever installs, starts or removes the app, or writes in its folder for it. It is beside
 * the folder, which goes with the app.
 */
export function macPluginAppLock(bundleId: string, homeDirectory?: string): string {
  const id = bundleId.slice(bundleId.lastIndexOf(".") + 1);
  return path.join(macPluginAppsFolder(homeDirectory), `${id}.lock`);
}

/** The one folder files cross that app's edge through, `<call>/<name>` in it. */
export function macPluginAppFilesFolder(bundleId: string, homeDirectory?: string): string {
  return path.join(macPluginAppFolder(bundleId, homeDirectory), "Files");
}

/** darwin's `O_NOFOLLOW_ANY` (`<sys/fcntl.h>`), which Node does not name: no link anywhere in a path. */
export const noFollowAny = 0x20000000;

/** One of the folders above, made if need be and this person's alone. None is reached by a link. */
export async function ensureMacPluginFolder(folder: string): Promise<void> {
  await ensurePrivateDirectory(folder, "A folder of Opensteer's plugins is a link.", noFollowAny);
}
