import path from "node:path";
import { ComputerUsePlatformUnavailable, type PortableComputerUseStrategy } from "./strategy.js";

/**
 * Which display server the person's session runs, which decides what consent
 * looks like: a Wayland compositor asks through the desktop portals (ScreenCast,
 * RemoteDesktop), an X11 session has no consent step and may lack XTEST.
 */
export function linuxComputerUseBackend(
  env: NodeJS.ProcessEnv = process.env,
): "linux-wayland" | "linux-x11" {
  const session = env.XDG_SESSION_TYPE?.toLowerCase();
  if (session === "wayland" || (session !== "x11" && env.WAYLAND_DISPLAY)) return "linux-wayland";
  return "linux-x11";
}

/**
 * `$XDG_RUNTIME_DIR/opensteer/computer-use.sock`: the runtime directory is the
 * user's own (0700, on tmpfs, removed at logout), so the socket is reachable by
 * that user alone and never outlives the session it serves.
 */
export function linuxComputerUseSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.posix.join(linuxRuntimeDirectory(env), "opensteer", "computer-use.sock");
}

/** The binary media socket beside the JSON one, speaking `@opensteer/media/wire` version 1. */
export function linuxComputerUseMediaSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.posix.join(linuxRuntimeDirectory(env), "opensteer", "computer-use-media.sock");
}

function linuxRuntimeDirectory(env: NodeJS.ProcessEnv): string {
  const runtime = env.XDG_RUNTIME_DIR;
  if (!runtime || !path.posix.isAbsolute(runtime))
    throw new ComputerUsePlatformUnavailable(
      "Computer use needs a graphical session on this computer (XDG_RUNTIME_DIR is not set).",
    );
  return runtime;
}

/**
 * Linux: a protocol-12 driver in the person's graphical session. Under Wayland
 * it captures and acts only within portal consent the person gave; under X11 it
 * may see without being able to act. Either way it acts through the shared
 * pointer and keyboard, which the Host leases one task at a time.
 */
export function linuxComputerUseStrategy(
  env: NodeJS.ProcessEnv = process.env,
): PortableComputerUseStrategy {
  return {
    kind: "v12-driver",
    platform: "linux",
    backend: linuxComputerUseBackend(env),
    protocolVersion: 12,
    endpoint: linuxComputerUseSocketPath(env),
    mediaEndpoint: linuxComputerUseMediaSocketPath(env),
  };
}
