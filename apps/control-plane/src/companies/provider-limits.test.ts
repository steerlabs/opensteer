import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { discoverOIDCConfig } from "@better-auth/sso";
import { afterEach, expect, it, vi } from "vitest";

/**
 * The limits our patch gives every request the sign-in plugin sends to a company's provider,
 * against a real server and Node's own `fetch`: its discovery stands for all of them here.
 */
const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function discoverAt(
  answer: (document: string, ...exchange: Parameters<RequestListener>) => void,
) {
  const server = createServer((request, response) => {
    const document = { issuer, authorization_endpoint: `${issuer}/a`, jwks_uri: `${issuer}/k` };
    answer(JSON.stringify({ ...document, token_endpoint: `${issuer}/t` }), request, response);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return discoverOIDCConfig({ issuer, isTrustedOrigin: () => true });
}

it("reads an ordinary answer, compressed or not", async () => {
  for (const compressed of [false, true])
    expect(
      await discoverAt((document, _request, response) => {
        response.setHeader("content-type", "application/json");
        if (compressed) response.setHeader("content-encoding", "gzip");
        response.end(compressed ? gzipSync(document) : document);
      }),
    ).toMatchObject({ tokenEndpoint: expect.stringMatching(/\/t$/u) });
});

it("stops reading an answer larger than 1 MiB, also one that was small on its way", async () => {
  for (const compressed of [false, true])
    await expect(
      discoverAt((document, _request, response) => {
        const large = document.padEnd(3 * 1024 * 1024);
        response.setHeader("content-type", "application/json");
        if (compressed) response.setHeader("content-encoding", "gzip");
        response.end(compressed ? gzipSync(large) : large);
      }),
    ).rejects.toThrow("larger than 1 MiB");
});

it("waits 10 seconds for the whole answer, not only for its start", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 100));
  await expect(
    discoverAt((document, _request, response) => {
      response.setHeader("content-type", "application/json");
      response.write(document.slice(0, 10));
      setTimeout(() => response.end(document.slice(10)), 2_000).unref();
    }),
  ).rejects.toThrow("within 10 seconds");
  expect(limit).toHaveBeenCalledWith(10_000);
});
