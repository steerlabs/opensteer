import { createServer, type Socket } from "node:net";
import { createHostTransport, type HostTransport } from "@opensteer/runner-client";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { openAppTunnel } from "./app-tunnel.js";

const servers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of servers.splice(0)) await close();
});

/** A Home whose tunnel route takes the connection and never answers its upgrade. */
async function silentHome() {
  const held: Socket[] = [];
  const server = createServer((socket) => held.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(async () => {
    for (const socket of held) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  const transport = createHostTransport({
    mode: "development",
    hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
  });
  const sockets: WebSocket[] = [];
  const hostTransport: HostTransport = {
    origin: transport.origin,
    url: (path) => transport.url(path),
    fetch: (path, init) => transport.fetch(path, init),
    request: (path, init) => transport.request(path, init),
    webSocket: (path, options) => {
      const socket = transport.webSocket(path, options);
      sockets.push(socket);
      return socket;
    },
  };
  return { hostTransport, sockets, held };
}

// Ending a handshake cuts the socket, and ws reports that as an error a tick later, after the
// wait for "open" stopped listening. Unheard, that error ended the whole Runner process, so a
// Home that cancelled a tunnel, or stopped its app, while the tunnel connected took the computer
// offline.
it.each([
  ["the Home cancels it or stops its app", "request"],
  ["its setup runs out of time", "setup"],
] as const)(
  "ends a tunnel still connecting when %s, and the Runner lives on",
  async (_, ending) => {
    const { hostTransport, sockets, held } = await silentHome();
    const request = new AbortController();
    const setup = new AbortController();
    const opening = openAppTunnel(hostTransport, "ticket", 1, request.signal, setup.signal);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const [socket] = sockets;
    expect(socket?.readyState).toBe(WebSocket.CONNECTING);

    (ending === "request" ? request : setup).abort();

    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    // The socket closes as ws ends a cut handshake, with nothing left to throw.
    await vi.waitFor(() => expect(socket?.readyState).toBe(WebSocket.CLOSED));
  },
);
