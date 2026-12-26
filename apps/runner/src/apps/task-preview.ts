import { execFile } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
export class PreviewOffline extends Error {
  override readonly name = "PreviewOffline";
  constructor() {
    super("The dev server isn't running.");
  }
}

type Owner = { pid: number; user: number };

/** ss can spell both ends of an IPv4 connection as IPv4-mapped addresses
 * when the listener accepts both families. Require exactly one matching owner. */
export function linuxPeerPid(
  output: string,
  host: "127.0.0.1" | "::1",
  port: number,
  client: number,
): number | undefined {
  const ips = host === "::1" ? ["[::1]"] : ["127.0.0.1", "[::ffff:127.0.0.1]"];
  const rows = output.split("\n").filter((line) => {
    const pair = /^\s*(?:ESTAB\s+)?\d+\s+\d+\s+(\S+)\s+(\S+)/u.exec(line);
    return pair && ips.some((ip) => pair[1] === ip + ":" + port && pair[2] === ip + ":" + client);
  });
  if (rows.length !== 1) return undefined;
  const matches = [...rows[0]!.matchAll(/\("[^"]+",pid=(\d+),/gu)];
  return matches.length === 1 ? Number(matches[0]![1]) : undefined;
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
    // TCP can connect while the socket is still in the listen queue. Give the server
    // a moment to accept this socket. Never reconnect, send a byte or retry a known owner.
    for (const wait of [0, 20, 60]) {
      if (wait) await delay(wait, undefined, { signal });
      if (socket.destroyed) return;
      const { stdout } = await run(
        "/usr/bin/ss",
        ["-Htnp", "state", "established", `( sport = :${port} and dport = :${client} )`],
        options,
      );
      const pid = linuxPeerPid(stdout, host, port, client);
      if (pid) {
        const { uid } = await stat("/proc/" + pid);
        return { pid, user: uid };
      }
      if (stdout.includes("users:")) return;
    }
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
