import { rmSync } from "node:fs";
import path from "node:path";
import {
  computerUseDriverProtocolVersion,
  runnerIntegrationsProtocolVersion,
  macOwnerViewVersion,
  type ComputerUseBridgeDriver,
  type DriverBackend,
  type RunnerIntegrationsModule,
} from "@opensteer/protocol";
import type { HostTransport } from "@opensteer/runner-client";
import { IphoneScreenDriver } from "./iphone-screen-driver.js";
import { macBuiltinPlugins, type BuiltinPlugins } from "./builtin-plugins.js";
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
  /**
   * A Windows or Linux desktop's live window video: whether its driver streams it now. Absent
   * on a Mac, whose window video its owner view version says.
   */
  readonly windowVideo?: () => boolean;
  readonly descriptor: RunnerIntegrationsModule;
  /**
   * The descriptor as this computer's driver now describes itself, on a Windows or Linux desktop
   * whose driver can answer after the Runner started: a boot probe that timed out states only
   * what the platform always is, and the first description after it may add window video.
   */
  readonly currentDescriptor?: () => RunnerIntegrationsModule;
  /**
   * Called when `currentDescriptor` or `servesBuiltinPlugins` would say something new; the hello
   * must be said again.
   */
  readonly onDescriptorChanged?: (listener: () => void) => () => void;
  /** The MCP servers this computer runs, on every platform the module is prepared on. */
  readonly localMcp: LocalMcpServers;
  /** Present where a desktop may serve plugins of its own: a Mac with its bridge. */
  readonly builtinPlugins?: BuiltinPlugins;
  /** Whether that desktop can serve them now, which is what the hello says. */
  readonly servesBuiltinPlugins?: () => boolean;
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
  // A Mac's bridge reaches the signed Swift helper; a Windows or Linux desktop's
  // reaches its Driver Protocol v12 driver. Each opens only when the desktop
  // app minted a bridge for this Runner.
  const computerUse = options.computerUseBridge
    ? new ComputerUseHandler({
        bridge: options.computerUseBridge,
        // Only a Windows or Linux desktop names a v12 driver; a Mac's bridge is asked as before.
        driverProtocol: platform !== "darwin",
      })
    : undefined;
  const portable = computerUse !== undefined && platform !== "darwin";
  // The driver the descriptor states: the boot probe's answer, then each later description, so a
  // driver that was slow to start (or restarted) is never stated without its video for good.
  let driver = portable ? await probeDesktopDriver(computerUse) : undefined;
  // The same for a Mac's own plugins, asked beside the iPhone below.
  const pluginsAsked =
    computerUse && !portable
      ? computerUse.dataGrants({ deadline: Date.now() + 5_000 }).catch(() => undefined)
      : undefined;
  let phoneScreens = platform === "darwin" ? options.phoneScreens : undefined;
  // The iPhone bridge is the Mac's; a Windows or Linux desktop is never asked for it.
  if (computerUse && !portable && !phoneScreens) {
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
  await pluginsAsked;
  // Only a Mac's desktop runs Opensteer Apple Data.
  const builtinPlugins = computerUse && !portable ? macBuiltinPlugins(computerUse) : undefined;
  const providers = computerAppProviders(
    platform,
    computerUse
      ? {
          computerUsePermissions: async () => await computerUse.permissions(),
          helperData: computerUse,
          desktopDriver: async () => {
            await computerUse.permissions();
            return computerUse.driver();
          },
        }
      : {},
  );
  const describe = (): RunnerIntegrationsModule => ({
    // The signed descriptor states shipped protocol support. The status
    // cadence reports transient helper readiness on this same connection.
    ...(computerUse && !portable
      ? ({ computerUseVersion: 2, ownerViewVersion: macOwnerViewVersion } as const)
      : {}),
    ...(computerUse && !portable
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
    // A Windows or Linux desktop states its v12 driver and nothing Apple: no
    // protected login text, password sign-in or card use, and no background
    // input — its driver acts through the person's shared pointer and keyboard.
    ...(portable
      ? {
          computerUseVersion: 2 as const,
          computerUseDriver: portableDriverDescriptor(platform, driver),
          // Window video through the same OS-neutral relay a Mac uses, promised only when
          // the desktop's driver streams it: its media pipe names an H.264 codec, which
          // Desktop states as live capture video in the driver it describes.
          ...(portableDriverStreamsVideo(driver)
            ? { macWindowVideoVersion: 1 as const, displayProfile: 1 as const }
            : {}),
        }
      : {}),
    ...(phoneScreens ? { screenDrivers: 1 as const, screenDriverStandby: 1 as const } : {}),
    pluginDataRemoval: 1,
    ...(options.helperBinary ? { appFiles: 1 as const } : {}),
    platform,
    protocolVersion: runnerIntegrationsProtocolVersion,
  });
  const descriptorListeners = new Set<() => void>();
  const stopWatchingDriver =
    portable && computerUse
      ? computerUse.onDriverDescribed(() => {
          const next = computerUse.driver();
          // A lost bridge says nothing about the driver: the last description stands.
          if (!next) return;
          const before = descriptorSignature(describe());
          driver = next;
          if (descriptorSignature(describe()) !== before)
            for (const listener of descriptorListeners) listener();
        })
      : undefined;
  const stopWatchingPlugins =
    computerUse && !portable
      ? computerUse.onServesPluginsChanged(() => {
          for (const listener of descriptorListeners) listener();
        })
      : undefined;
  return {
    ...(options.helperBinary
      ? { files: { dataDirectory: options.dataDirectory, helperBinary: options.helperBinary } }
      : {}),
    close: async () => {
      stopWatchingDriver?.();
      stopWatchingPlugins?.();
      descriptorListeners.clear();
      await phoneScreens?.shutdown();
      computerUse?.close();
    },
    ...(phoneScreens ? { phoneScreens } : {}),
    ...(computerUse ? { computerUse } : {}),
    ...(computerUse && portable ? { windowVideo: () => computerUse.streamsWindowVideo() } : {}),
    ...(builtinPlugins ? { builtinPlugins } : {}),
    ...(computerUse && !portable
      ? { servesBuiltinPlugins: () => computerUse.servesPlugins() }
      : {}),
    localMcp: new LocalMcpServers({
      ...(builtinPlugins ? { builtin: builtinPlugins } : {}),
      ...(options.hostTransport ? { hostTransport: options.hostTransport } : {}),
      stateDirectory: path.join(options.dataDirectory, "private", "harness-state"),
    }),
    descriptor: describe(),
    ...(portable ? { currentDescriptor: describe } : {}),
    ...(computerUse
      ? {
          onDescriptorChanged: (listener: () => void) => {
            descriptorListeners.add(listener);
            return () => descriptorListeners.delete(listener);
          },
        }
      : {}),
    providers,
  };
}

/**
 * What a hello says of this computer's integrations, for "has it changed": the descriptor with
 * its keys in a stable order, and whether it offers plugins of its own.
 */
export function descriptorSignature(
  descriptor: RunnerIntegrationsModule,
  builtinPlugins = false,
): string {
  return JSON.stringify({ builtinPlugins, descriptor }, (_key, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
}

/** The desktop's first answer, within the budget a Runner start can afford. */
async function probeDesktopDriver(
  computerUse: ComputerUseHandler,
): Promise<ComputerUseBridgeDriver | undefined> {
  try {
    await computerUse.permissions({ deadline: Date.now() + 5_000 });
    return computerUse.driver();
  } catch {
    // A driver that is not installed yet is described by what its platform always is.
    return undefined;
  }
}

/**
 * Whether a Windows or Linux desktop's driver streams live window video: the
 * description its desktop gave, whose capture `video` Desktop sets exactly
 * when the driver's media pipe has a codec it relays.
 */
export function portableDriverStreamsVideo(driver: ComputerUseBridgeDriver | undefined): boolean {
  return driver?.capabilities.capture.video === true;
}

/**
 * The descriptor's statement of a Windows or Linux driver. Before the driver
 * answers, its platform alone decides: neither OS has background input, so it
 * is stated as shared-desktop input, which the Host leases one task at a time.
 */
export function portableDriverDescriptor(
  platform: "win32" | "linux",
  driver: ComputerUseBridgeDriver | undefined,
): NonNullable<RunnerIntegrationsModule["computerUseDriver"]> {
  const backend: DriverBackend =
    driver?.capabilities.backend ??
    (platform === "win32"
      ? "windows"
      : process.env["XDG_SESSION_TYPE"] === "wayland" || process.env["WAYLAND_DISPLAY"]
        ? "linux-wayland"
        : "linux-x11");
  const input = driver?.capabilities.input;
  return {
    protocolVersion: computerUseDriverProtocolVersion,
    backend,
    inputScope: input?.scope ?? "shared-desktop",
    backgroundControl: false,
    sharedDesktopInput: input?.sharedDesktopInput ?? true,
  };
}
