import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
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
  const { certificate, key } = standInCertificate(hosts);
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

/**
 * A self-signed X.509 certificate for `hosts`, valid for a day around now.
 * Node makes keys and signatures but no certificates, so its few fields are
 * written here as DER (RFC 5280, section 4.1).
 */
function standInCertificate(hosts: readonly string[]): { certificate: string; key: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaWithSha256 = der(0x30, der(0x06, Buffer.from("2a8648ce3d040302", "hex")));
  const commonName = der(0x06, Buffer.from("550403", "hex"));
  const name = der(
    0x30,
    der(0x31, der(0x30, commonName, der(0x0c, Buffer.from("Opensteer stand-in")))),
  );
  const day = 24 * 60 * 60_000;
  // UTCTime, with two digits for the year, is what dates before 2050 must use.
  const time = (at: number) =>
    der(
      0x17,
      Buffer.from(
        new Date(at)
          .toISOString()
          .slice(2)
          .replace(/[-:T]|\.\d+/gu, ""),
      ),
    );
  const extension = (id: string, critical: boolean, value: Buffer) =>
    der(
      0x30,
      der(0x06, Buffer.from(id, "hex")),
      ...(critical ? [der(0x01, Buffer.from([0xff]))] : []),
      der(0x04, value),
    );
  const contents = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    // Positive and without a leading zero byte.
    der(0x02, Buffer.concat([Buffer.from([0x40]), randomBytes(8)])),
    ecdsaWithSha256,
    name,
    der(0x30, time(Date.now() - day), time(Date.now() + day)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(
      0xa3,
      der(
        0x30,
        // Trusted directly, so it stands for its own authority.
        extension("551d13", true, der(0x30, der(0x01, Buffer.from([0xff])))),
        extension("551d11", false, der(0x30, ...hosts.map((host) => der(0x82, Buffer.from(host))))),
      ),
    ),
  );
  const signature = sign("sha256", contents, privateKey);
  const certificate = der(
    0x30,
    contents,
    ecdsaWithSha256,
    der(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const lines = certificate.toString("base64").replace(/.{1,64}/gu, "$&\n");
  return {
    certificate: `-----BEGIN CERTIFICATE-----\n${lines}-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** One DER value: its tag, its length and its contents. */
function der(tag: number, ...contents: readonly Buffer[]): Buffer {
  const body = Buffer.concat(contents);
  const length =
    body.length < 0x80
      ? [body.length]
      : body.length < 0x100
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
