import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  classifyHostTransportNetworkFailure,
  createHostTransport,
  HostTransportError,
  type HostTransportCauseCode,
} from "./host-transport.js";

const servers: Server[] = [];

async function startHttpServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ readonly origin: URL; readonly server: Server }> {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { origin: new URL(`http://127.0.0.1:${port}`), server };
}

async function allocateClosedLoopbackOrigin(): Promise<URL> {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  return new URL(`http://127.0.0.1:${port}`);
}

async function readStream(stream: AsyncIterable<Uint8Array | Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("HostTransport", () => {
  describe("policy validation and url() same-origin guard", () => {
    it("validates the Host origin once at creation time", () => {
      expect(() =>
        createHostTransport({
          hostOrigin: new URL("http://remote.example:4310"),
          mode: "production",
        }),
      ).toThrow(/HTTPS/);
      expect(() =>
        createHostTransport({
          hostOrigin: new URL("https://user:pass@remote.example"),
          mode: "production",
        }),
      ).toThrow(/without credentials/);
      expect(() =>
        createHostTransport({
          hostOrigin: new URL("https://remote.example/subpath"),
          mode: "production",
        }),
      ).toThrow(/HTTP origin/);

      const loopbackProd = createHostTransport({
        hostOrigin: new URL("http://127.0.0.1:4310"),
        mode: "production",
      });
      expect(loopbackProd.origin.origin).toBe("http://127.0.0.1:4310");
    });

    it("resolves same-origin paths and rejects anything that leaves the origin", () => {
      const transport = createHostTransport({
        hostOrigin: new URL("https://home.example:8443"),
        mode: "production",
      });

      expect(transport.url("/internal/v1/runners?target=bash").href).toBe(
        "https://home.example:8443/internal/v1/runners?target=bash",
      );
      expect(transport.url("https://home.example:8443/v1/health").href).toBe(
        "https://home.example:8443/v1/health",
      );

      for (const bad of [
        "https://evil.example/steal",
        "//evil.example/steal",
        "http://home.example:8443/downgrade",
        "https://home.example:9443/other-port",
        "https://user:pass@home.example:8443/creds",
        "javascript:alert(1)",
        "\\\\evil.example\\steal",
      ]) {
        expect(() => transport.url(bad), bad).toThrow(/left its Host origin/);
      }

      // Mutating the exposed URL instance does not weaken the internal origin check.
      transport.origin.hostname = "evil.example";
      expect(() => transport.url("https://evil.example/steal")).toThrow(/left its Host origin/);
      expect(transport.url("/internal/v1/ok").origin).toBe("https://home.example:8443");
    });
  });

  describe("fetch()", () => {
    it("merges apiVersionHeaders with caller headers and returns 2xx responses", async () => {
      let seenHeaders: IncomingHttpHeaders | undefined;
      let seenUrl: string | undefined;
      const { origin } = await startHttpServer((req, res) => {
        seenHeaders = req.headers;
        seenUrl = req.url;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      const response = await transport.fetch("/internal/v1/ping?hello=world", {
        headers: {
          Origin: "https://evil.example",
          authorization: "Bearer test-token",
          "x-custom": "yes",
        },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(seenUrl).toBe("/internal/v1/ping?hello=world");
      expect(seenHeaders?.origin).toBeUndefined();
      expect(seenHeaders?.authorization).toBe("Bearer test-token");
      expect(seenHeaders?.["x-custom"]).toBe("yes");
      for (const [key, value] of Object.entries(apiVersionHeaders())) {
        expect(seenHeaders?.[key.toLowerCase()]).toBe(value);
      }
    });

    it("never replays an empty or non-empty POST on HTTP 421 Misdirected Request", async () => {
      let emptyPostHits = 0;
      let bodyPostHits = 0;
      const { origin } = await startHttpServer((req, res) => {
        req.resume();
        req.once("end", () => {
          if (req.url === "/empty-421") emptyPostHits += 1;
          if (req.url === "/body-421") bodyPostHits += 1;
          res.writeHead(421, { "content-type": "text/plain" });
          res.end("misdirected");
        });
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      // Empty POST with expect: "any" -> exact single delivery, returns 421
      const emptyAny = await transport.fetch("/empty-421", { expect: "any", method: "POST" });
      expect(emptyAny.status).toBe(421);
      expect(await emptyAny.text()).toBe("misdirected");
      expect(emptyPostHits).toBe(1);

      // Empty POST with expect: "ok" -> exact single delivery, throws refused 421
      emptyPostHits = 0;
      await expect(transport.fetch("/empty-421", { method: "POST" })).rejects.toMatchObject({
        kind: "refused",
        method: "POST",
        route: "/empty-421",
        status: 421,
      });
      expect(emptyPostHits).toBe(1);

      // Non-empty POST with expect: "any" -> exact single delivery, returns 421
      const bodyAny = await transport.fetch("/body-421", {
        body: JSON.stringify({ action: "charge" }),
        expect: "any",
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(bodyAny.status).toBe(421);
      expect(await bodyAny.text()).toBe("misdirected");
      expect(bodyPostHits).toBe(1);

      // Non-empty POST with expect: "ok" -> exact single delivery, throws refused 421
      bodyPostHits = 0;
      await expect(
        transport.fetch("/body-421", {
          body: JSON.stringify({ action: "charge" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      ).rejects.toMatchObject({
        kind: "refused",
        method: "POST",
        route: "/body-421",
        status: 421,
      });
      expect(bodyPostHits).toBe(1);
    });

    it("does not impose undici's 300s headersTimeout on delayed headers and honors optional timeoutMs", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      let releaseSlowHeaders: (() => void) | undefined;
      const slowReceived = Promise.withResolvers<void>();
      const { origin } = await startHttpServer((req, res) => {
        req.resume();
        req.once("end", () => {
          if (req.url === "/slow-approval") {
            releaseSlowHeaders = () => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ approved: true }));
            };
            slowReceived.resolve();
            return;
          }
          // /hang-headers never replies so explicit timeoutMs fires after connect.
        });
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      // Delayed headers well beyond 300s succeed when caller does not set timeoutMs.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let settled = false;
        const controller = new AbortController();
        const pending = transport
          .fetch("/slow-approval", {
            body: JSON.stringify({ wait: "human" }),
            headers: { "content-type": "application/json" },
            method: "POST",
            signal: controller.signal,
          })
          .finally(() => {
            settled = true;
          });
        await slowReceived.promise;
        await vi.advanceTimersByTimeAsync(600_000);
        expect(settled).toBe(false);
        releaseSlowHeaders!();
        const response = await pending;
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ approved: true });
      } finally {
        vi.useRealTimers();
      }

      // Explicit timeoutMs triggers post-connect replyLost (never unreachable).
      let timeoutError: unknown;
      try {
        await transport.fetch("/hang-headers", {
          body: "{}",
          method: "POST",
          timeoutMs: 50,
        });
      } catch (error) {
        timeoutError = error;
      }
      expect(timeoutError).toBeInstanceOf(HostTransportError);
      expect(timeoutError).toMatchObject({
        code: "UND_ERR_HEADERS_TIMEOUT",
        kind: "replyLost",
        method: "POST",
        route: "/hang-headers",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("classifies 502, 503, 504, and 530 as gateway errors and other non-2xx as refused without retrying", async () => {
      let hits = 0;
      const { origin } = await startHttpServer((req, res) => {
        hits += 1;
        const status = Number(new URL(req.url ?? "/", "http://127.0.0.1").pathname.slice(1));
        res.writeHead(status, { "content-type": "text/plain" });
        res.end("secret-body-should-not-leak");
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      for (const status of [502, 503, 504, 530]) {
        hits = 0;
        let caught: unknown;
        try {
          await transport.fetch(`/${status}?token=super-secret-query`, { method: "POST" });
        } catch (error) {
          caught = error;
        }
        expect(hits).toBe(1);
        expect(caught).toBeInstanceOf(HostTransportError);
        const err = caught as HostTransportError;
        expect(err.kind).toBe("gateway");
        expect(err.status).toBe(status);
        expect(err.code).toBeUndefined();
        expect(err.method).toBe("POST");
        expect(err.route).toBe(`/${status}`);
        expect(err.cause).toBeUndefined();
        expect(err.message).not.toContain("super-secret-query");
        expect(err.message).not.toContain("secret-body-should-not-leak");
        expect(err.message).toContain(`HTTP ${status}`);
      }

      for (const status of [400, 401, 403, 404, 500]) {
        hits = 0;
        let caught: unknown;
        try {
          await transport.fetch(`/${status}?token=super-secret-query`);
        } catch (error) {
          caught = error;
        }
        expect(hits).toBe(1);
        expect(caught).toBeInstanceOf(HostTransportError);
        const err = caught as HostTransportError;
        expect(err.kind).toBe("refused");
        expect(err.status).toBe(status);
        expect(err.code).toBeUndefined();
        expect(err.method).toBe("GET");
        expect(err.route).toBe(`/${status}`);
        expect(err.cause).toBeUndefined();
        expect(err.message).not.toContain("super-secret-query");
      }
    });

    it("returns raw responses when expect is 'any' and enforces redirect error/manual modes", async () => {
      const { origin } = await startHttpServer((req, res) => {
        if (req.url === "/redirect") {
          res.writeHead(302, { location: "/target" });
          res.end();
          return;
        }
        if (req.url === "/status-503") {
          res.writeHead(503);
          res.end("down");
          return;
        }
        res.writeHead(200);
        res.end("target-reached");
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      const raw503 = await transport.fetch("/status-503", { expect: "any" });
      expect(raw503.status).toBe(503);
      expect(await raw503.text()).toBe("down");

      // Default redirect: "error" refuses redirects instead of following them.
      await expect(transport.fetch("/redirect")).rejects.toBeInstanceOf(HostTransportError);

      // redirect: "manual" with expect: "any" returns the 302 directly (CredentialProxy contract).
      const manualAny = await transport.fetch("/redirect", {
        expect: "any",
        redirect: "manual",
      });
      expect(manualAny.status).toBe(302);
      expect(manualAny.headers.get("location")).toBe("/target");

      // redirect: "manual" with default expect: "ok" classifies 302 as refused.
      await expect(transport.fetch("/redirect", { redirect: "manual" })).rejects.toMatchObject({
        kind: "refused",
        status: 302,
      });

      // Disallowed redirect mode at runtime is rejected.
      await expect(
        transport.fetch("/redirect", { redirect: "follow" as unknown as "error" }),
      ).rejects.toThrow(/redirect/i);
    });

    it("classifies real ECONNREFUSED as unreachable and socket reset as replyLost", async () => {
      const closedOrigin = await allocateClosedLoopbackOrigin();
      const closedTransport = createHostTransport({ hostOrigin: closedOrigin, mode: "production" });

      let refusedError: unknown;
      try {
        await closedTransport.fetch("/internal/v1/check?token=secret-token");
      } catch (error) {
        refusedError = error;
      }
      expect(refusedError).toBeInstanceOf(HostTransportError);
      expect(refusedError).toMatchObject({
        code: "ECONNREFUSED",
        kind: "unreachable",
        method: "GET",
        route: "/internal/v1/check",
      });
      expect((refusedError as HostTransportError).cause).toBeUndefined();
      expect((refusedError as HostTransportError).message).not.toContain("secret-token");
      expect((refusedError as HostTransportError).message).toContain("nothing was sent");

      let resetHits = 0;
      const { origin } = await startHttpServer((req) => {
        resetHits += 1;
        req.socket.destroy();
      });
      const resetTransport = createHostTransport({ hostOrigin: origin, mode: "production" });

      let resetError: unknown;
      try {
        await resetTransport.fetch("/internal/v1/drop?token=secret-token", { method: "POST" });
      } catch (error) {
        resetError = error;
      }
      expect(resetHits).toBe(1);
      expect(resetError).toBeInstanceOf(HostTransportError);
      expect((resetError as HostTransportError).kind).toBe("replyLost");
      expect((resetError as HostTransportError).method).toBe("POST");
      expect((resetError as HostTransportError).route).toBe("/internal/v1/drop");
      expect((resetError as HostTransportError).cause).toBeUndefined();
      expect((resetError as HostTransportError).message).not.toContain("secret-token");
      expect((resetError as HostTransportError).message).toContain("may have been sent");
    });

    it("classifies every allowlisted cause code and socket-connect state without leaking raw causes", () => {
      const unreachableCodes: HostTransportCauseCode[] = [
        "ECONNREFUSED",
        "ENOTFOUND",
        "EAI_AGAIN",
        "EHOSTUNREACH",
        "ENETUNREACH",
        "UND_ERR_CONNECT_TIMEOUT",
        "CERT_HAS_EXPIRED",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "SELF_SIGNED_CERT_IN_CHAIN",
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        "ERR_TLS_CERT_ALTNAME_INVALID",
      ];
      const replyLostCodes: HostTransportCauseCode[] = [
        "ECONNRESET",
        "EPIPE",
        "UND_ERR_SOCKET",
        "UND_ERR_HEADERS_TIMEOUT",
        "UND_ERR_BODY_TIMEOUT",
        "ERR_STREAM_PREMATURE_CLOSE",
      ];

      for (const code of unreachableCodes) {
        const inner = Object.assign(new Error("leaked Bearer secret-token-123"), { code });
        const wrapped = new TypeError("request failed", {
          cause: new AggregateError([inner], "aggregate secret"),
        });
        expect(
          classifyHostTransportNetworkFailure(wrapped, { socketConnected: false }),
          code,
        ).toEqual({ code, kind: "unreachable" });
        // Once the socket has connected, request bytes may have been sent -> always replyLost.
        expect(
          classifyHostTransportNetworkFailure(wrapped, { socketConnected: true }),
          code,
        ).toEqual({ code, kind: "replyLost" });
        const err = new HostTransportError({
          code,
          kind: "unreachable",
          method: "GET",
          origin: "https://home.example",
          route: "/v1/a",
        });
        expect(err.cause, code).toBeUndefined();
        expect(err.message, code).not.toContain("secret-token-123");
        expect(err.message, code).not.toContain("aggregate secret");
      }

      // Bare ETIMEDOUT is unreachable ONLY when proven pre-connect; post-connect or unknown is replyLost.
      const bareTimeout = Object.assign(new Error("socket timed out"), { code: "ETIMEDOUT" });
      expect(classifyHostTransportNetworkFailure(bareTimeout, { socketConnected: false })).toEqual({
        code: "ETIMEDOUT",
        kind: "unreachable",
      });
      expect(classifyHostTransportNetworkFailure(bareTimeout, { socketConnected: true })).toEqual({
        code: "ETIMEDOUT",
        kind: "replyLost",
      });
      expect(classifyHostTransportNetworkFailure(bareTimeout)).toEqual({
        code: "ETIMEDOUT",
        kind: "replyLost",
      });

      for (const code of replyLostCodes) {
        const inner = Object.assign(new Error("leaked Bearer secret-token-456"), { code });
        const wrapped = new TypeError("request failed", { cause: inner });
        expect(
          classifyHostTransportNetworkFailure(wrapped, { socketConnected: false }),
          code,
        ).toEqual({ code, kind: "replyLost" });
        expect(
          classifyHostTransportNetworkFailure(wrapped, { socketConnected: true }),
          code,
        ).toEqual({ code, kind: "replyLost" });
      }

      // Unrecognized code -> UNKNOWN
      expect(
        classifyHostTransportNetworkFailure(
          Object.assign(new Error("raw internal secret"), { code: "SOME_UNLISTED_CODE" }),
        ),
      ).toEqual({ code: "UNKNOWN", kind: "replyLost" });

      // Cyclic cause chain -> bounded and returns UNKNOWN without hanging
      const cyclic: { cause?: unknown; code?: string } = { code: "OTHER" };
      cyclic.cause = cyclic;
      expect(classifyHostTransportNetworkFailure(cyclic)).toEqual({
        code: "UNKNOWN",
        kind: "replyLost",
      });

      // Cause deeper than max depth (6) -> returns UNKNOWN
      let deep: Error = Object.assign(new Error("too deep"), { code: "ECONNREFUSED" });
      for (let i = 0; i < 8; i += 1) {
        deep = new Error(`layer-${i}`, { cause: deep });
      }
      expect(classifyHostTransportNetworkFailure(deep)).toEqual({
        code: "UNKNOWN",
        kind: "replyLost",
      });
    });

    it("rethrows signal.reason unchanged on pre-aborted and in-flight aborts", async () => {
      let hits = 0;
      const { origin } = await startHttpServer(() => {
        hits += 1;
        // Never answer so abort fires in-flight.
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      const preAborted = new AbortController();
      const preReason = new Error("caller-cancelled-before-start");
      preAborted.abort(preReason);
      await expect(transport.fetch("/v1/hang", { signal: preAborted.signal })).rejects.toBe(
        preReason,
      );
      expect(hits).toBe(0);

      const inFlight = new AbortController();
      const inFlightReason = new Error("caller-cancelled-in-flight");
      const pending = transport.fetch("/v1/hang", { signal: inFlight.signal });
      inFlight.abort(inFlightReason);
      await expect(pending).rejects.toBe(inFlightReason);
    });
  });

  describe("request()", () => {
    it("streams GET downloads and PUT uploads with explicit content-length and apiVersionHeaders", async () => {
      let receivedMethod: string | undefined;
      let receivedHeaders: IncomingHttpHeaders | undefined;
      let receivedBody: Buffer | undefined;

      const { origin } = await startHttpServer((req, res) => {
        receivedMethod = req.method;
        receivedHeaders = req.headers;
        if (req.method === "PUT") {
          void readStream(req).then((body) => {
            receivedBody = body;
            res.writeHead(204);
            res.end();
          });
          return;
        }
        if (req.url === "/download-404") {
          res.writeHead(404);
          res.end("missing");
          return;
        }
        res.writeHead(200, { "content-length": "11" });
        res.write("hello ");
        res.end("world");
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      // Streaming GET
      const getResponse = await transport.request("/download", {
        headers: { authorization: "Bearer get-token" },
      });
      expect(getResponse.statusCode).toBe(200);
      expect((await readStream(getResponse)).toString("utf8")).toBe("hello world");
      expect(receivedMethod).toBe("GET");
      expect(receivedHeaders?.authorization).toBe("Bearer get-token");
      for (const [key, value] of Object.entries(apiVersionHeaders())) {
        expect(receivedHeaders?.[key.toLowerCase()]).toBe(value);
      }

      // Non-2xx returns the IncomingMessage directly for streaming callers to inspect.
      const missingResponse = await transport.request("/download-404");
      expect(missingResponse.statusCode).toBe(404);
      missingResponse.resume();

      // Streaming PUT with multi-chunk AsyncIterable and explicit content-length
      async function* chunks(): AsyncIterable<Uint8Array> {
        yield new Uint8Array(Buffer.from("part-1-"));
        yield new Uint8Array(Buffer.from("part-2"));
      }
      const putResponse = await transport.request("/upload", {
        headers: {
          authorization: "Bearer put-token",
          "content-length": "13",
          "content-type": "application/octet-stream",
        },
        method: "PUT",
        upload: chunks(),
      });
      expect(putResponse.statusCode).toBe(204);
      putResponse.resume();
      expect(receivedMethod).toBe("PUT");
      expect(receivedHeaders?.["content-length"]).toBe("13");
      expect(receivedHeaders?.authorization).toBe("Bearer put-token");
      expect(receivedBody?.toString("utf8")).toBe("part-1-part-2");
    });

    it("classifies transport errors, preserves caller abort reasons, and preserves local upload errors", async () => {
      const closedOrigin = await allocateClosedLoopbackOrigin();
      const closedTransport = createHostTransport({ hostOrigin: closedOrigin, mode: "production" });

      await expect(
        closedTransport.request("/internal/v1/files/1?secret=nope"),
      ).rejects.toMatchObject({
        code: "ECONNREFUSED",
        kind: "unreachable",
        method: "GET",
        route: "/internal/v1/files/1",
      });

      const { origin } = await startHttpServer((req) => {
        if (req.url?.startsWith("/reset")) {
          req.socket.destroy();
          return;
        }
        // Leave open for abort/upload-source-error tests.
        req.resume();
      });
      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      await expect(transport.request("/reset?secret=nope")).rejects.toMatchObject({
        kind: "replyLost",
        method: "GET",
        route: "/reset",
      });

      const controller = new AbortController();
      const reason = new Error("request-aborted");
      const pending = transport.request("/hang", { signal: controller.signal });
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);

      const localFailure = new Error("local-file-exceeded-size");
      async function* failingUpload(): AsyncIterable<Uint8Array> {
        yield new Uint8Array(Buffer.from("abc"));
        throw localFailure;
      }
      await expect(
        transport.request("/upload", {
          headers: { "content-length": "100" },
          method: "PUT",
          upload: failingUpload(),
        }),
      ).rejects.toBe(localFailure);

      await expect(transport.request("https://evil.example/file")).rejects.toThrow(
        /left its Host origin/,
      );
    });

    it("handles out-of-range HTTP statuses (600, 999) and control bytes in reason phrases without crashing", async () => {
      const sendRawReply = async (rawStatusLine: string, body = ""): Promise<URL> => {
        const tcp = createTcpServer((socket) => {
          socket.once("data", () => {
            socket.end(
              `${rawStatusLine}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            );
          });
        });
        tcp.listen(0, "127.0.0.1");
        await once(tcp, "listening");
        const { port } = tcp.address() as AddressInfo;
        servers.push(tcp as unknown as Server);
        return new URL(`http://127.0.0.1:${port}`);
      };

      for (const status of [600, 999]) {
        const origin = await sendRawReply(`HTTP/1.1 ${status} Weird`);
        const transport = createHostTransport({ hostOrigin: origin, mode: "development" });
        await expect(
          transport.fetch("/internal/v1/mcp", { expect: "any", method: "POST" }),
        ).rejects.toMatchObject({
          kind: "replyLost",
          method: "POST",
          route: "/internal/v1/mcp",
        });
      }

      const weirdReasonOrigin = await sendRawReply("HTTP/1.1 200 O\x01K", "ok-body");
      const transport = createHostTransport({ hostOrigin: weirdReasonOrigin, mode: "development" });
      const response = await transport.fetch("/internal/v1/mcp", {
        expect: "any",
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok-body");
    });
  });

  describe("webSocket()", () => {
    it("resolves ws:/wss:, strips Origin, disables perMessageDeflate, and refuses redirects", async () => {
      let upgradeHeaders: IncomingHttpHeaders | undefined;
      const { origin, server } = await startHttpServer((req, res) => {
        if (req.url === "/redirect-ws") {
          res.writeHead(302, { location: "/ws" });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
      server.on("upgrade", (req, socket, head) => {
        if (req.url === "/redirect-ws") {
          socket.write("HTTP/1.1 302 Found\r\nLocation: /ws\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        upgradeHeaders = req.headers;
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.send("welcomed");
        });
      });

      const transport = createHostTransport({ hostOrigin: origin, mode: "production" });

      const socket = transport.webSocket("/ws", {
        headers: {
          Origin: "https://evil.example",
          origin: "https://also-evil.example",
          authorization: "Bearer ws-ticket",
        },
        maxPayload: 65_536,
      });
      try {
        expect(socket.url).toBe(`ws://127.0.0.1:${origin.port}/ws`);
        const [message] = (await once(socket, "message")) as [Buffer];
        expect(message.toString("utf8")).toBe("welcomed");
        expect(upgradeHeaders?.origin).toBeUndefined();
        expect(upgradeHeaders?.authorization).toBe("Bearer ws-ticket");
        expect(upgradeHeaders?.["sec-websocket-extensions"]).toBeUndefined();
        for (const [key, value] of Object.entries(apiVersionHeaders())) {
          expect(upgradeHeaders?.[key.toLowerCase()]).toBe(value);
        }
      } finally {
        socket.close();
      }

      // Redirects are never followed on WebSocket upgrades.
      const redirected = transport.webSocket("/redirect-ws");
      const [redirectError] = (await once(redirected, "error")) as [Error];
      expect(redirectError).toBeInstanceOf(Error);
      redirected.terminate();

      // Leaving origin throws synchronously.
      expect(() => transport.webSocket("wss://evil.example/ws")).toThrow(/left its Host origin/);
    });

    it("gives up on a Home that takes the connection and never answers it", async () => {
      const asked = Promise.withResolvers<unknown>();
      const silent = createTcpServer((taken) => taken.once("data", asked.resolve));
      silent.listen(0, "127.0.0.1");
      await once(silent, "listening");
      const { port } = silent.address() as AddressInfo;
      const over = connect(port, "127.0.0.1");
      await once(over, "connect");
      const limits = vi.spyOn(over, "setTimeout");
      const hostOrigin = new URL(`http://127.0.0.1:${String(port)}`);
      const socket = createHostTransport({ hostOrigin, mode: "development" }).webSocket("/ws", {
        over,
      });
      try {
        await asked.promise;
        expect(limits.mock.calls[0]?.[0]).toBe(15_000);
        over.emit("timeout");
        const [error] = (await once(socket, "error")) as [Error];
        expect(error.message).toBe("Opening handshake has timed out");
      } finally {
        over.destroy();
        silent.close();
      }
    });

    it("goes over a connection that is open already, and still checks who answers", async () => {
      const directory = await mkdtemp(join(tmpdir(), "opensteer-over-"));
      const openssl =
        "req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=home.example -addext subjectAltName=DNS:home.example -keyout key -out cert";
      execFileSync("openssl", openssl.split(" "), { cwd: directory, stdio: "pipe" });
      const cert = await readFile(join(directory, "cert"), "utf8");
      const server = createHttpsServer({ cert, key: await readFile(join(directory, "key")) });
      new WebSocketServer({ server }).on("connection", (ws) => ws.send("welcomed"));
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as AddressInfo;
      const trusted = tls.getCACertificates("default");
      tls.setDefaultCACertificates([cert]);
      // Neither name leads anywhere: only the given connection reaches the server.
      const dial = async (host: string) => {
        const over = connect(port, "127.0.0.1");
        await once(over, "connect");
        const hostOrigin = new URL(`https://${host}:${String(port)}`);
        return createHostTransport({ hostOrigin, mode: "production" }).webSocket("/ws", { over });
      };
      try {
        const socket = await dial("home.example");
        const [message] = (await once(socket, "message")) as [Buffer];
        expect(message.toString("utf8")).toBe("welcomed");
        socket.terminate();
        const [error] = (await once(await dial("other.example"), "error")) as [Error];
        expect(error).toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
      } finally {
        tls.setDefaultCACertificates(trusted);
        server.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
  });
});
