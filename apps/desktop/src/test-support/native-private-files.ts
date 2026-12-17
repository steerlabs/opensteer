import path from "node:path";
import {
  openDesktopPrivateFilesystem,
  type DesktopPrivateFilesystem,
} from "../secrets/desktop-private-files.js";

/** The native private-files helper the app ships, as `pnpm test` builds it beside the runner. */
export const nativePrivateFilesHelper = path.resolve(
  import.meta.dirname,
  `../../../runner/native-fs-helper/opensteer-native-fs${process.platform === "win32" ? ".exe" : ""}`,
);

/**
 * The same private filesystem the app opens at launch, rooted at `root`: what it writes carries
 * the protection every launch's reads require (on Windows, an explicit access list).
 */
export function nativePrivateFilesForTest(root: string): Promise<DesktopPrivateFilesystem> {
  return openDesktopPrivateFilesystem({ binary: nativePrivateFilesHelper, root });
}
