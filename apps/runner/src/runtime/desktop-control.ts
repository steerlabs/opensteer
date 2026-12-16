import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { z } from "zod";

export const DesktopRunnerReadySchema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  token: z.uuid(),
  earlierBootsContained: z.boolean(),
});
export type DesktopRunnerReady = z.infer<typeof DesktopRunnerReadySchema>;

// Covers the desktop’s final activity read and its 30-second shutdown deadline.
const holdMs = 40_000;

export async function startDesktopRunnerControl(
  idle: () => boolean,
  earlierBootsContained = true,
  allowIdleCheck = false,
) {
  const token = randomUUID();
  let until = 0;
  const held = () => performance.now() < until;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}` || request.method !== "POST") {
      response.writeHead(403).end();
      return;
    }
    // An idle observation must never block work. A workspace must still
    // acquire a fresh hold before committing to a power transition.
    if (allowIdleCheck && request.url === "/idle") {
      response.writeHead(!held() && idle() ? 204 : 409).end();
      return;
    }
    if (request.url === "/release") {
      until = 0;
      response.writeHead(204).end();
      return;
    }
    if (request.url !== "/hold" || held() || !idle()) {
      response.writeHead(409).end();
      return;
    }
    until = performance.now() + holdMs;
    response.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Runner control address");
  server.unref();
  return {
    ready: { port: address.port, token, earlierBootsContained },
    held,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function holdDesktopRunnerIdle(
  ready: DesktopRunnerReady,
): Promise<{ current(): boolean; release(): Promise<void> } | null> {
  const until = performance.now() + holdMs;
  const ask = (path: "/hold" | "/release") =>
    fetch(`http://127.0.0.1:${ready.port}${path}`, {
      headers: { authorization: `Bearer ${ready.token}` },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1_000),
    });
  const response = await ask("/hold").catch(() => null);
  if (response?.status !== 204) return null;
  return {
    current: () => performance.now() < until,
    release: async () => {
      if (performance.now() < until) await ask("/release").catch(() => undefined);
    },
  };
}
