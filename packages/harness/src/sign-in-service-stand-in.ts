import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";

/** A loopback stand-in for the HTTPS hosts an engine renews its sign-in with. */
export interface SignInServiceStandIn {
  /** The engine's only way to any host: an HTTP proxy. */
  readonly proxy: string;
  /** The certificate, in PEM, that the engine must trust for the stand-in's hosts. */
  readonly certificate: string;
  close(): Promise<void>;
}

export interface SignInServiceStandInOptions {
  /** Served by the stand-in. Every other host is refused. */
  readonly hosts: readonly string[];
  /** `body` is the whole request. */
  readonly answer: (request: IncomingMessage, body: string, response: ServerResponse) => void;
  readonly otherHost: (host: string) => void;
}

const requestMaxBytes = 1024 * 1024;

/**
 * An engine reaches its sign-in service by a fixed name over TLS, so the
 * stand-in answers for that name behind a proxy, with a certificate made for
 * this one use that nothing but the examined process is told to trust.
 */
export async function startSignInServiceStandIn({
  answer,
  hosts,
  otherHost,
}: SignInServiceStandInOptions): Promise<SignInServiceStandIn> {
  const { certificate, key } = await standInCertificate(hosts);
  const sockets = new Set<Socket>();
  const secure = createSecureServer({ cert: certificate, key }, (request, response) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > requestMaxBytes) request.destroy();
      else chunks.push(chunk);
    });
    request.on("error", () => undefined);
    request.once("end", () => answer(request, Buffer.concat(chunks).toString("utf8"), response));
  });
  secure.on("tlsClientError", () => undefined);
  const proxy = createServer((request, response) => {
    request.resume();
    response.writeHead(502).end();
    otherHost(URL.parse(request.url ?? "")?.host ?? "unknown");
  });
  proxy.on("connect", (request, socket: Socket, head: Buffer) => {
    socket.on("error", () => undefined);
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const host = request.url ?? "unknown";
    if (!hosts.some((served) => host === `${served}:443`)) {
      socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n");
      return otherHost(host);
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    secure.emit("connection", socket);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      proxy.off("error", reject);
      resolve();
    });
  });
  return {
    proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    certificate,
    close: () =>
      new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        proxy.closeAllConnections();
        for (const socket of sockets) socket.destroy();
      }),
  };
}

// The PCC image ships OpenSSL. Keep both PEM blocks in the pipe and give
// the examined engine only the certificate, never the private key.
async function standInCertificate(hosts: readonly string[]) {
  const { stdout } = await promisify(execFile)(
    process.platform === "linux" ? "/usr/bin/openssl" : "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=Opensteer stand-in",
      "-addext",
      "subjectAltName=" + hosts.map((host) => "DNS:" + host).join(","),
      "-keyout",
      "-",
    ],
    { timeout: 5000 },
  );
  const split = stdout.indexOf("-----BEGIN CERTIFICATE-----");
  if (split <= 0) throw new Error("OpenSSL did not return a key and certificate");
  return { key: stdout.slice(0, split), certificate: stdout.slice(split) };
}
