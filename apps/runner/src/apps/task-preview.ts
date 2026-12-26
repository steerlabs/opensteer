import { execFile } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { promisify } from "node:util";

const run = promisify(execFile);
export class PreviewOffline extends Error {
  override readonly name = "PreviewOffline";
  constructor() {
    super("The dev server isn't running.");
  }
}

type Owner = { pid: number; user: number };

// Inspect the accepted end of this connection, never a cached port owner. A listener can
// change between requests. No HTTP bytes travel until this exact peer has been checked.
async function peer(socket: Socket, signal: AbortSignal): Promise<Owner | undefined> {
  const { remoteAddress: host, remotePort: port, localPort: client } = socket;
  if (!port || !client || (host !== "127.0.0.1" && host !== "::1")) return;
  const ip = host === "::1" ? "[::1]" : host;
  const options = { signal, timeout: 2000, maxBuffer: 64 * 1024 };
  if (process.platform === "darwin") {
    const { stdout } = await run(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-iTCP@" + ip + ":" + port, "-sTCP:ESTABLISHED", "-Fpun"],
      options,
    );
    const matches = stdout
      .split(/^p/mu)
      .filter((group) => group.split("\n").includes(`n${ip}:${port}->${ip}:${client}`));
    if (matches.length !== 1) return;
    const group = matches[0]!;
    return {
      pid: Number(group.split("\n")[0]),
      user: Number(/^u(\d+)$/mu.exec(group)?.[1]),
    };
  }
  if (process.platform === "linux") {
    const { stdout } = await run(
      "/usr/bin/ss",
      ["-Htnp", "state", "established", `( src ${ip}:${port} and dst ${ip}:${client} )`],
      options,
    );
    const matches = [...stdout.matchAll(/\("([^"]+)",pid=(\d+),/gu)];
    if (matches.length !== 1) return;
    const pid = Number(matches[0]![2]);
    const { uid } = await stat("/proc/" + pid);
    return { pid, user: uid };
  }
  return undefined;
}

/** Task links always terminate on the Runner's own loopback, with no hostname resolution. */
export async function connectTaskPreview(
  port: number,
  owns: (pid: number) => Promise<boolean>,
  signal: AbortSignal,
): Promise<Socket> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new PreviewOffline();
  for (const host of ["127.0.0.1", "::1"]) {
    signal.throwIfAborted();
    const socket = connect({ host, port });
    socket.on("error", () => undefined);
    try {
      await once(socket, "connect", { signal });
    } catch (error) {
      socket.destroy();
      signal.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code !== "ECONNREFUSED" &&
        !(host === "::1" && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT"))
      )
        throw new PreviewOffline();
      continue;
    }
    const owner = await peer(socket, signal).catch(() => undefined);
    if (
      owner &&
      owner.user === process.getuid?.() &&
      !socket.destroyed &&
      !signal.aborted &&
      (await owns(owner.pid).catch(() => false)) &&
      !socket.destroyed &&
      !signal.aborted
    )
      return socket;
    socket.destroy();
    throw new PreviewOffline();
  }
  throw new PreviewOffline();
}
