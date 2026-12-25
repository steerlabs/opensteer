import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

/** A company's gateway: it lists its models to whoever has a key of it, in its own time. */
export async function startGateway(key: string, ...models: string[]) {
  const gateway = {
    keys: new Set([key]),
    asked: [] as string[],
    /** How long it takes to answer; `Infinity` for one that never does. */
    takesMs: 0,
  };
  const closing = new AbortController();
  const server = createServer((request, response) => {
    void (async () => {
      const key = request.headers.authorization?.replace("Bearer ", "") ?? "";
      gateway.asked.push(key);
      if (gateway.takesMs === Infinity) return;
      // oxlint-disable-next-line opensteer/no-real-time-wait-in-tests -- A slow gateway is what is tested, and the engine's own clock runs in real time.
      if (gateway.takesMs) await delay(gateway.takesMs, undefined, { signal: closing.signal });
      if (!gateway.keys.has(key)) {
        response.writeHead(401).end(`Incorrect API key provided: ${key}`);
        return;
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ data: models.map((id) => ({ id })) }));
    })().catch(() => undefined);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return Object.assign(gateway, {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      closing.abort();
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  });
}
