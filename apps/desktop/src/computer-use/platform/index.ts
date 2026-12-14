import { linuxComputerUseStrategy } from "./linux.js";
import { macosComputerUseStrategy } from "./macos.js";
import { ComputerUsePlatformUnavailable, type ComputerUsePlatformStrategy } from "./strategy.js";
import { windowsComputerUseStrategy } from "./windows.js";

export * from "./strategy.js";
export { linuxComputerUseStrategy } from "./linux.js";
export { macosComputerUseStrategy } from "./macos.js";
export { windowsComputerUseStrategy } from "./windows.js";
export { PortableComputerUseDriver, type PortableComputerUseDriverStatus } from "./portable.js";
export { ComputerUseDriverClient, ComputerUseDriverFailure } from "./driver-client.js";
export {
  PortableComputerUseSidecar,
  portableComputerUseHelperLocation,
  resolvePortableComputerUseHelper,
  type PortableComputerUseHelperLocation,
  type PortableComputerUseHelperResolution,
  type PortableComputerUseSidecarState,
} from "./sidecar.js";

/**
 * The strategy for this desktop's OS, or why it has none. A platform this app
 * has no driver for, and a session without a graphical runtime, have none:
 * computer use is then off, never pointed at another OS's helper.
 */
export function selectComputerUsePlatform(
  platform: NodeJS.Platform,
  options: { readonly homeDirectory?: string; readonly env?: NodeJS.ProcessEnv } = {},
): ComputerUsePlatformStrategy | ComputerUsePlatformUnavailable {
  try {
    switch (platform) {
      case "darwin":
        return macosComputerUseStrategy(options.homeDirectory);
      case "win32":
        return windowsComputerUseStrategy();
      case "linux":
        return linuxComputerUseStrategy(options.env);
      default:
        return new ComputerUsePlatformUnavailable(
          "Computer use is not available on this operating system.",
        );
    }
  } catch (error) {
    if (error instanceof ComputerUsePlatformUnavailable) return error;
    throw error;
  }
}
