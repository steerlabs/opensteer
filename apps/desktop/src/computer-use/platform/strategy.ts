import type { DriverBackend, computerUseHelperProtocolVersion } from "@opensteer/protocol";

/**
 * How this desktop reaches its computer-use driver.
 *
 * - macOS runs the Swift helper, which keeps the protocol it had before drivers:
 *   Desktop adapts it (`helper-client.ts`), installs it, and owns its grants and
 *   Locked Use exactly as before.
 * - Windows and Linux run a native driver that speaks protocol 12 directly over
 *   a per-user local endpoint — a named pipe or a Unix socket — with the binary
 *   media wire beside it. Nothing Apple-only (Locked Use, protected login text,
 *   password sign-in, card use, Apple data grants) exists there.
 *
 * The bridge server (`computer-use-bridge-server.ts`) and worker drain sit above
 * every strategy unchanged.
 */
export type ComputerUsePlatformStrategy = MacComputerUseStrategy | PortableComputerUseStrategy;

export interface MacComputerUseStrategy {
  readonly kind: "macos-helper";
  readonly platform: "darwin";
  readonly backend: "macos";
  /** The protocol the installed helper speaks, which the adapter translates. */
  readonly protocolVersion: typeof computerUseHelperProtocolVersion;
  /** The helper's Unix socket. */
  readonly endpoint: string;
}

export interface PortableComputerUseStrategy {
  readonly kind: "v12-driver";
  readonly platform: "win32" | "linux";
  readonly backend: Exclude<DriverBackend, "macos">;
  readonly protocolVersion: 12;
  /** The JSON endpoint: a named pipe on Windows, a Unix socket on Linux. */
  readonly endpoint: string;
  /** The binary media endpoint beside it, `@opensteer/media/wire` version 1. */
  readonly mediaEndpoint: string;
}

/** Why a platform has no strategy: said to the person, never parsed. */
export class ComputerUsePlatformUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComputerUsePlatformUnavailable";
  }
}
