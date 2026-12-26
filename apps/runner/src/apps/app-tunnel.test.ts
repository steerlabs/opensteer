import { once, getEventListeners } from "node:events";
import { createServer, type Socket } from "node:net";
import { createHostTransport, type HostTransport } from "@opensteer/runner-client";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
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

/** A Home that accepts the tunnel, and a plugin server on this computer that never ends a socket. */
async function openHome() {
  const home = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const plugin = createServer({ allowHalfOpen: true });
  const pluginSockets: Socket[] = [];
  plugin.on("connection", (socket) => {
    socket.on("error", () => undefined);
    socket.resume();
    pluginSockets.push(socket);
  });
  await Promise.all([
    once(home, "listening"),
    new Promise<void>((resolve) => plugin.listen(0, "127.0.0.1", resolve)),
  ]);
  servers.push(async () => {
    for (const client of home.clients) client.terminate();
    for (const socket of pluginSockets) socket.destroy();
    await new Promise<void>((resolve) => home.close(() => resolve()));
    await new Promise<void>((resolve) => plugin.close(() => resolve()));
  });
  const homeAddress = home.address();
  const pluginAddress = plugin.address();
  if (!homeAddress || typeof homeAddress === "string") throw new Error("Missing test address");
  if (!pluginAddress || typeof pluginAddress === "string") throw new Error("Missing test address");
  const hostTransport = createHostTransport({
    mode: "development",
    hostOrigin: new URL(`http://127.0.0.1:${homeAddress.port}`),
  });
  return { home, hostTransport, pluginPort: pluginAddress.port, pluginSockets };
}

// The Runner's signal lives as long as its connection to the Home. A listener left on it keeps the
// finished tunnel's sockets and buffers in memory for days.
it("leaves nothing on the caller's signal once a tunnel ends", async () => {
  const { home, hostTransport, pluginPort, pluginSockets } = await openHome();
  const request = new AbortController();
  for (let count = 1; count <= 3; count += 1) {
    const tunnel = await openAppTunnel(
      hostTransport,
      "ticket",
      pluginPort,
      request.signal,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(pluginSockets).toHaveLength(count));
    pluginSockets[count - 1]!.end();
    for (const client of home.clients) client.close();
    await tunnel.done;
  }
  await vi.waitFor(() => expect(getEventListeners(request.signal, "abort")).toHaveLength(0));
});

it("closes the plugin's socket when the tunnel is stopped, though its server never ends it", async () => {
  const { hostTransport, pluginPort, pluginSockets } = await openHome();
  const request = new AbortController();
  const tunnel = await openAppTunnel(
    hostTransport,
    "ticket",
    pluginPort,
    request.signal,
    new AbortController().signal,
  );
  await vi.waitFor(() => expect(pluginSockets).toHaveLength(1));
  const closed = once(pluginSockets[0]!, "end");
  request.abort();
  await tunnel.done;
  await closed;
  // A socket that only half-closed takes every write; a destroyed one answers with a reset.
  await vi.waitFor(() => {
    pluginSockets[0]!.write("late");
    expect(pluginSockets[0]!.destroyed).toBe(true);
  });
});
