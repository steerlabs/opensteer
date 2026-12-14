import { createMacosNativePasskeys } from "./macos-native-passkeys.js";
import type { NativePasskeys } from "./native-passkeys.js";
import { WindowsNativePasskeys } from "./windows-native-passkeys.js";

export function createNativePasskeys(
  options: {
    platform?: NodeJS.Platform;
    load?: () => unknown;
    log?: (domain: string, code: number) => void;
    helperPath?: string;
  } = {},
): NativePasskeys {
  switch (options.platform ?? process.platform) {
    case "darwin":
      return createMacosNativePasskeys(options);
    case "win32":
      return new WindowsNativePasskeys(options.helperPath);
    default:
      return {
        available: () => false,
        perform: async (_, signal) => ({
          kind: "refused",
          error: signal.aborted ? "AbortError" : "NotAllowedError",
        }),
      };
  }
}
