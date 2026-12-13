import { rmSync } from "node:fs";
import path from "node:path";
import {
  runnerIntegrationsProtocolVersion,
  macOwnerViewVersion,
  type RunnerIntegrationsModule,
} from "@opensteer/protocol";
import type { HostTransport } from "@opensteer/runner-client";
import { IphoneScreenDriver } from "./iphone-screen-driver.js";
import { ComputerUseHandler } from "./computer-use-handler.js";
import { LocalMcpServers } from "./local-mcp-servers.js";
import type { ComputerAppProvider } from "./provider.js";
import type { PhoneScreenDriver } from "./phone-screen-driver.js";
import { computerAppProviders } from "./registry.js";

export interface PreparedIntegrationsModule {
  readonly files?: { readonly dataDirectory: string; readonly helperBinary: string };
  /**
   * Present exactly when the desktop app offers this Runner computer use on
   * the Mac they share. It owns the loopback bridge, which is why it is
   * prepared once here rather than per Host connection: the status cadence and
   * the computer-use frames are the same Mac and must be the same socket.
   */
  readonly computerUse?: ComputerUseHandler;
  readonly phoneScreens?: PhoneScreenDriver;
  readonly descriptor: RunnerIntegrationsModule;
  /** The MCP servers this computer runs, on every platform the module is prepared on. */
  readonly localMcp: LocalMcpServers;
  readonly providers: readonly ComputerAppProvider[];
  /** Releases what preparation opened. Called when the Runner stops. */
  readonly close?: () => Promise<void> | void;
}

/**
 * The integrations module this computer offers: local MCP servers wherever it
 * runs, and the native app providers its platform has, which may be none.
 */
export async function prepareIntegrationsModule(options: {
  /** The bridge the desktop minted for this slot, on a Mac it supervises. */
  readonly computerUseBridge?: { readonly token: string; readonly url: URL };
  /** Runner state root; obsolete local consent caches are removed at startup. */
  readonly dataDirectory: string;
  readonly phoneScreens?: PhoneScreenDriver;
  readonly hostTransport?: HostTransport;
  readonly helperBinary?: string;
  readonly platform: NodeJS.Platform;
}): Promise<PreparedIntegrationsModule | undefined> {
  // The descriptor names one of three platforms, so a Runner on any other —
  // aix, freebsd, a future one — is narrowed out before the registry is asked:
  // it could only answer with providers none of them declares anyway.
  const { platform } = options;
  rmSync(path.join(options.dataDirectory, "private", "app-files"), {
    recursive: true,
    force: true,
  });
  // Only the Host's exact-launch consent remains authoritative after upgrade.
  try {
    rmSync(path.join(options.dataDirectory, "integrations", "mcp-approvals.json"), { force: true });
  } catch {
    /* Obsolete cache is never read. */
  }

  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") return undefined;
  // No other platform has a helper behind the bridge, so a pair configured
  // elsewhere opens nothing rather than a socket to a server that cannot exist.
  const computerUse =
    platform === "darwin" && options.computerUseBridge
      ? new ComputerUseHandler({ bridge: options.computerUseBridge })
      : undefined;
  let phoneScreens = platform === "darwin" ? options.phoneScreens : undefined;
  if (computerUse && !phoneScreens) {
    try {
      await computerUse.iphoneRequest(
        "iphone.targets",
        { assignments: [] },
        {
          deadline: Date.now() + 5000,
        },
      );
      phoneScreens = new IphoneScreenDriver({ bridge: computerUse });
    } catch {
      // Older desktops do not offer iPhone control on this bridge.
    }
  }
  const providers = computerAppProviders(
    platform,
    computerUse
      ? {
          computerUsePermissions: async () => await computerUse.permissions(),
          helperData: computerUse,
        }
      : {},
  );
  return {
    ...(options.helperBinary
      ? { files: { dataDirectory: options.dataDirectory, helperBinary: options.helperBinary } }
      : {}),
    close: async () => {
      await phoneScreens?.shutdown();
      computerUse?.close();
    },
    ...(phoneScreens ? { phoneScreens } : {}),
    ...(computerUse ? { computerUse } : {}),
    localMcp: new LocalMcpServers({
      ...(options.hostTransport ? { hostTransport: options.hostTransport } : {}),
      stateDirectory: path.join(options.dataDirectory, "private", "harness-state"),
    }),
    descriptor: {
      // The signed descriptor states shipped protocol support. The status
      // cadence reports transient helper readiness on this same connection.
      ...(computerUse
        ? ({ computerUseVersion: 2, ownerViewVersion: macOwnerViewVersion } as const)
        : {}),
      ...(computerUse
        ? {
            macSessionVersion: 1,
            macWindowVideoVersion: 1,
            displayProfile: 1,
            macOwnerInputVersion: 2,
            loginText: 1,
            passwordSignIn: 2,
            cardUse: 1,
          }
        : {}),
      ...(phoneScreens ? { screenDrivers: 1 as const, screenDriverStandby: 1 as const } : {}),
      pluginDataRemoval: 1,
      ...(options.helperBinary ? { appFiles: 1 as const } : {}),
      platform,
      protocolVersion: runnerIntegrationsProtocolVersion,
    },
    providers,
  };
}
