import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { ComputerUseBridgeClient } from "./computer-use-bridge-client.js";

describe("ComputerUseBridgeClient", () => {
  it("ends a connection that never opened as a refused request, never as an error nobody handles", async () => {
    // A busy computer: the desktop's port accepts, and nothing answers the upgrade in time.
    const silent = createServer();
    const accepted: Socket[] = [];
    silent.on("connection", (socket) => accepted.push(socket.on("error", () => undefined)));
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    const address = silent.address();
    if (!address || typeof address === "string") throw new Error("missing silent port");
    const unhandled = vi.fn();
    process.on("uncaughtExceptionMonitor", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = new ComputerUseBridgeClient({
      token: "c".repeat(43),
      url: new URL(`ws://127.0.0.1:${address.port}/v1/computer-use`),
    });
    try {
      const refused = expect(
        client.request("permissions.get", {}, { deadline: Date.now() + 60_000 }),
      ).rejects.toMatchObject({ code: "failed", name: "ComputerUseBridgeError" });
      await vi.advanceTimersByTimeAsync(5_000);
      await refused;
      // The socket says on a later tick that it was closed before it opened.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      client.close();
      vi.useRealTimers();
      process.off("uncaughtExceptionMonitor", unhandled);
      for (const socket of accepted) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });
});
