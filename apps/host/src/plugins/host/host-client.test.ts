import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { afterEach, describe, expect, it } from "vitest";
import { PluginHostClient } from "./host-client.js";
import { PluginHostError } from "./host-error.js";
import type { HostLease } from "./host-process.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

async function serve(status: number, body: unknown) {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A host that hands out the given URLs in turn and records what happens to each lease. */
function host(...urls: string[]) {
  const events: string[] = [];
  const leases: AbortController[] = [];
  return {
    events,
    leases,
    lease(): Promise<HostLease> {
      const url = urls[leases.length];
      if (url === undefined) throw new Error("No host left");
      const lost = new AbortController();
      const index = leases.push(lost);
      events.push(`lease ${index}`);
      return Promise.resolve({
        url,
        token: "token",
        lost: lost.signal,
        release: () => events.push(`release ${index}${lost.signal.aborted ? " after loss" : ""}`),
      });
    },
  };
}

describe("the plugin host client", () => {
  it("sends again to the replacement when the host refused the connection before its end was heard", async () => {
    const dead = `http://127.0.0.1:${await freePort()}`;
    const fake = host(dead, await serve(200, { ok: true, workerdVersion: "1" }));
    const client = new PluginHostClient(fake);
    const answer = client.health();
    // The supervisor hears of the exit after the refusal; it ends only leases still held.
    await expect.poll(() => fake.events).toContain("lease 1");
    setTimeout(() => fake.leases[0]!.abort(new Error("ended")), 20);
    await expect(answer).resolves.toEqual({ ok: true, workerdVersion: "1" });
    expect(fake.events).toEqual(["lease 1", "release 1 after loss", "lease 2", "release 2"]);
  });

  it("does not send a streamed body twice", async () => {
    const fake = host(`http://127.0.0.1:${await freePort()}`);
    const client = new PluginHostClient(fake);
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode("once"));
        controller.close();
      },
    });
    const call = { build: "b".repeat(64), caller: null, context: context() };
    await expect(
      client.serve("p", call, { path: "/upload", method: "POST", body }),
    ).rejects.toMatchObject({ kind: "not-started", message: "The plugin host was not listening" });
    expect(fake.events).toEqual(["lease 1", "release 1"]);
  });

  it("tells a refusal from a plugin failure and from an answer out of shape", async () => {
    const refusing = new PluginHostClient(host(await serve(409, { error: "Not active" })));
    await expect(refusing.health()).rejects.toEqual(new PluginHostError("refused", "Not active"));
    const failing = new PluginHostClient(host(await serve(500, { error: "It broke" })));
    await expect(failing.health()).rejects.toMatchObject({ kind: "plugin", message: "It broke" });
    const odd = new PluginHostClient(host(await serve(200, { ok: "yes" })));
    await expect(odd.health()).rejects.toMatchObject({
      kind: "plugin",
      message: "The plugin host answered /__host/health out of shape",
    });
  });
});

function context() {
  return {
    invocation: "inv",
    via: "home",
    reference: null,
    kind: "internal",
    name: "test",
  } as const;
}
