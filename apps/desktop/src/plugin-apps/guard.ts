import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import path from "node:path";
import {
  defaultSignedHelperRun,
  runSignedHelperPeerVerifier,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";

import { PluginAppError } from "./plugin-apps.js";

/** What only macOS can say or do about an app this desktop starts for a plugin. */
export interface PluginAppGuard {
  /** Rejects unless the process on the other end of `socket` is that build, signed by Opensteer. */
  verifyPeer(
    app: { readonly build: number; readonly bundleId: string },
    socket: Socket,
    timeoutMs: number,
  ): Promise<void>;
  /**
   * Asks every running copy to quit and settles once each has. Rejects when one is still busy, and
   * for a helper from before the plugins (`takeover.ts`) while any copy at all still runs.
   */
  quit(bundleId: string): Promise<void>;
}

/**
 * The guard sealed inside this app (`native/plugin-app-guard`). It is never the copy of anything a
 * plugin brings: those live where any program of this person can write.
 */
export function sealedPluginAppGuard(options: {
  readonly developmentRoot: string;
  readonly packaged: boolean;
  readonly resourcesPath: string | undefined;
  readonly run?: SignedHelperProcess;
}): PluginAppGuard {
  const name = "opensteer-plugin-app-guard";
  const executable = options.packaged
    ? path.join(options.resourcesPath ?? "", "plugin-app-guard", name)
    : path.join(
        options.developmentRoot,
        "apps/desktop/generated-native",
        `darwin-${process.arch === "x64" ? "amd64" : "arm64"}`,
        name,
      );
  const run = options.run ?? defaultSignedHelperRun;
  const built = (): void => {
    if (!existsSync(executable))
      throw new PluginAppError(
        "The plugin app guard is not built; run pnpm --filter desktop build:plugin-app-guard.",
      );
  };
  return {
    quit: async (bundleId) => {
      built();
      await run(executable, ["quit", bundleId]);
    },
    verifyPeer: async ({ build, bundleId }, socket, timeoutMs) => {
      built();
      await runSignedHelperPeerVerifier(
        { peerLabel: "Plugin app" },
        executable,
        socket,
        timeoutMs,
        ["verify-peer", bundleId, String(build)],
      );
    },
  };
}
