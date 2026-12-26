import { execFile } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { promisify } from "node:util";

const run = promisify(execFile);
const unavailable = () => new Error("This preview is unavailable.");
export class PreviewOffline extends Error {
  override readonly name = "PreviewOffline";
  constructor() {
    super("The dev server isn't running.");
  }
}

type Owner = { pid: number; user: number; command: string };

export function previewOwner({ pid, user, command }: Owner) {
  return (
    user === process.getuid?.() &&
    pid > 1 &&
    pid !== process.pid &&
    pid !== process.ppid &&
    !!command &&
    !/opensteer|postgres|^ssh|chrom(e|ium)|electron|relay/iu.test(command)
  );
}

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
      ["-nP", "-a", "-iTCP@" + ip + ":" + port, "-sTCP:ESTABLISHED", "-Fpcun"],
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
      command: /^c(.+)$/mu.exec(group)?.[1] ?? "",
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
    return { pid, user: uid, command: matches[0]![1]! };
  }
  return undefined;
}

/** Task links always terminate on the Runner's own loopback, with no hostname resolution. */
export async function connectTaskPreview(
  port: number,
  homePort: number,
  signal: AbortSignal,
): Promise<Socket> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === homePort || port === 5432)
    throw unavailable();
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
        throw unavailable();
      continue;
    }
    const owner = await peer(socket, signal).catch(() => undefined);
    if (!signal.aborted && !socket.destroyed && owner && previewOwner(owner)) return socket;
    socket.destroy();
    throw unavailable();
  }
  throw new PreviewOffline();
}
