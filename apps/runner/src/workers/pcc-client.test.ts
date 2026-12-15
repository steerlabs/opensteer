import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PccClient, PccRefusal, releaseTimeoutMs } from "./pcc-client.js";

async function withSocket(
  reply: (response: ServerResponse) => void,
  test: (client: PccClient) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "pcc-"));
  const path = join(directory, "api.sock");
  const server = createServer((request, response) => {
    request.resume();
    reply(response);
  });
  try {
    server.listen(path);
    await once(server, "listening");
    await test(new PccClient("runner", path));
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("PCC release", () => {
  it.each([
    [200, '{"state":"released","accessClosed":true}', true],
    [200, '{"state":"released"}', false],
    [503, '{"error":{"reason":"unavailable","message":"offline","accessClosed":true}}', true],
    [403, '{"error":{"reason":"denied","message":"denied","accessClosed":true}}', true],
    [409, '{"error":{"reason":"computer-stopped","message":"stopped","accessClosed":true}}', true],
    [409, '{"error":{"reason":"worker-ended","message":"ended","accessClosed":true}}', true],
    [400, '{"error":{"reason":"invalid-request","message":"invalid","accessClosed":true}}', true],
    [503, '{"error":{"reason":"unavailable","message":"offline"}}', false],
  ] as const)("reads closure independently of status %i %s", async (status, body, closed) => {
    await withSocket(
      (res) => res.writeHead(status).end(body),
      async (client) => {
        const result = await client.release(randomUUID()).catch((error: unknown) => {
          if (!(error instanceof PccRefusal)) throw error;
          return error;
        });
        expect(result instanceof PccRefusal).toBe(status !== 200);
        expect(result.accessClosed === true).toBe(closed);
      },
    );
  });

  it("bounds a release that never replies", async () => {
    const deadline = new AbortController();
    await withSocket(
      () => deadline.abort(),
      async (client) => {
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
        await expect(client.release(randomUUID())).rejects.toMatchObject({ code: "ABORT_ERR" });
        expect(timeout).toHaveBeenCalledWith(releaseTimeoutMs);
        expect(releaseTimeoutMs).toBeGreaterThan(3000);
      },
    );
  });
});
