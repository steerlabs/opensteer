import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import type { PortableComputerUseStrategy } from "./strategy.js";

/**
 * The per-user name the Windows driver listens on.
 *
 * A named pipe is machine-global, so its name carries a hash of who it is for:
 * two people signed in to one PC each reach only their own driver. The driver
 * creates the pipe with a DACL for that user alone and refuses a second
 * instance (`FILE_FLAG_FIRST_PIPE_INSTANCE`), so a squatter cannot answer first.
 */
export function windowsComputerUsePipeHash(
  user: { readonly username: string; readonly homeDirectory: string } = {
    username: userInfo().username,
    homeDirectory: homedir(),
  },
): string {
  return createHash("sha256")
    .update(`${user.username.toLowerCase()}\0${user.homeDirectory.toLowerCase()}`)
    .digest("hex")
    .slice(0, 16);
}

export function windowsComputerUsePipePath(hash: string = windowsComputerUsePipeHash()): string {
  return `\\\\.\\pipe\\opensteer-computer-use-${hash}`;
}

/** The binary media pipe beside the JSON one, speaking `@opensteer/media/wire` version 1. */
export function windowsComputerUseMediaPipePath(
  hash: string = windowsComputerUsePipeHash(),
): string {
  return `\\\\.\\pipe\\opensteer-computer-use-${hash}-media`;
}

/**
 * Windows: a protocol-12 driver in the person's own session. It sees and acts
 * on that session's desktop only — never the secure desktop, never a window
 * running as administrator from an unelevated driver — and acts through the
 * shared pointer and keyboard, which the Host leases one task at a time.
 */
export function windowsComputerUseStrategy(hash?: string): PortableComputerUseStrategy {
  return {
    kind: "v12-driver",
    platform: "win32",
    backend: "windows",
    protocolVersion: 12,
    endpoint: windowsComputerUsePipePath(hash),
    mediaEndpoint: windowsComputerUseMediaPipePath(hash),
  };
}
