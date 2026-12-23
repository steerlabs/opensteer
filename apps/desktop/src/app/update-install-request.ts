import { rmSync } from "node:fs";
import { rememberHiddenRelaunch } from "./background-update.js";
import type { DesktopShutdown } from "./desktop-shutdown.js";
import { handOffDesktopUpdate, type DesktopUpdater } from "./desktop-updater.js";
import type { MacUpdateInstall } from "./mac-update-install.js";

export interface UpdateInstallRequestOptions {
  readonly updater: Pick<
    DesktopUpdater,
    | "cancelInstall"
    | "hasReadyArchive"
    | "installStillWanted"
    | "prepareInstall"
    | "recordInstallStart"
    | "state"
  >;
  readonly shutdown: Pick<DesktopShutdown, "requested" | "requestUpdate">;
  readonly macInstall?: Pick<MacUpdateInstall, "reopen"> | undefined;
  readonly windowVisible: () => boolean;
  readonly destroyWindows: () => void;
  /** Where an install says that the new version comes back in the menu bar. */
  readonly hiddenRelaunchPath: string;
  readonly reportNonFatal: (event: string, error: unknown) => void;
}

/**
 * `lastLook` runs once the update is prepared, and installs it by calling `handOver`. It throws
 * instead when the update should wait after all.
 */
export type UpdateInstallRequest = (
  lastLook?: (handOver: () => Promise<void>) => Promise<void>,
) => Promise<void>;

/**
 * The one way a downloaded update is installed. It is prepared first, with the app open and
 * nothing stopped: until it is handed over it can fail or be called off, and the app carries on.
 */
export function updateInstallRequest(options: UpdateInstallRequestOptions): UpdateInstallRequest {
  const { updater, shutdown, macInstall, hiddenRelaunchPath } = options;
  let handedOver = false;
  let watchingExit = false;
  /** Synchronous and never throws: it also runs as the process exits. */
  const callOff = () => {
    updater.cancelInstall();
    try {
      rmSync(hiddenRelaunchPath, { force: true });
    } catch {
      // A marker left behind expires on its own.
    }
  };
  return async (lastLook = (handOver) => handOver()) => {
    // A prepared Mac update installs on any exit, and a quit waits for nothing below. It stays
    // from the first request on: Squirrel may finish preparing one that was given up long ago.
    if (!watchingExit)
      process.once("exit", () => {
        if (!handedOver) callOff();
      });
    watchingExit = true;
    try {
      await updater.prepareInstall();
      // The new version comes back the way this one was left: in the menu bar, or showing.
      if (!options.windowVisible())
        await rememberHiddenRelaunch(hiddenRelaunchPath).catch((error: unknown) =>
          options.reportNonFatal("desktop.update.hidden-relaunch-failed", error),
        );
      await lastLook(async () => {
        if (shutdown.requested) throw new Error("The desktop is already shutting down.");
        if (!updater.installStillWanted())
          throw new Error("The desktop update is no longer the one to install.");
        handedOver = true;
        await shutdown.requestUpdate(
          async (controls) => {
            // A Mac recorded it before preparing, and has nothing left to wait for.
            if (!macInstall) await updater.recordInstallStart();
            await handOffDesktopUpdate({
              isReady: () => updater.state().status === "downloaded",
              verifyArchive: () => updater.hasReadyArchive(),
              destroyWindows: options.destroyWindows,
              controls,
            });
          },
          macInstall && { cancel: callOff, reopen: () => macInstall.reopen() },
        );
      });
    } catch (error) {
      if (!handedOver) callOff();
      throw error;
    }
  };
}
