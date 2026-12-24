import type { ComputerUseBridgeDriver, ComputerUsePermissions } from "@opensteer/protocol";
import { createDesktopAppProvider } from "./desktop-app-provider.js";
import { createMacosAppProvider } from "./macos-app-provider.js";
import type { ComputerAppProvider } from "./provider.js";

/** Providers are code shipped by this Runner, never definitions learned from a Host. */
export function computerAppProviders(
  platform: NodeJS.Platform,
  options: {
    /**
     * The bridge's `permissions.get`, present only when the desktop app
     * supervises this Runner. Computer use is registered either way: a Mac
     * without the desktop app reports the feature as unavailable rather than
     * leaving the definition out of the status frame, which a client would
     * read as a Mac still being asked.
     */
    readonly computerUsePermissions?: () => Promise<ComputerUsePermissions>;
    /**
     * The Windows or Linux desktop's v12 driver, present exactly when the
     * desktop app supervises this Runner there.
     */
    readonly desktopDriver?: () => Promise<ComputerUseBridgeDriver | undefined>;
  },
): readonly ComputerAppProvider[] {
  return [
    createMacosAppProvider(
      options.computerUsePermissions ? { permissions: options.computerUsePermissions } : {},
    ),
    // Only where the desktop app supervises this Runner: without its bridge a Windows or
    // Linux computer has no computer use to report, as a Mac without its helper has none.
    ...(options.desktopDriver ? [createDesktopAppProvider({ driver: options.desktopDriver })] : []),
  ].filter((provider) => provider.platforms.includes(platform));
}
