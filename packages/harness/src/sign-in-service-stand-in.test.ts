import { request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { connect } from "node:tls";
import { expect, it, vi } from "vitest";
import { startSignInServiceStandIn } from "./sign-in-service-stand-in.test-support.js";

/** One HTTPS request through the proxy, trusting only `authority`. */
async function ask(proxy: string, host: string, authority: string): Promise<string> {
  const { hostname, port } = new URL(proxy);
  const socket = await new Promise<Socket>((resolve, reject) => {
    const tunnel = httpRequest({ hostname, port, method: "CONNECT", path: `${host}:443` });
    tunnel.once("connect", (response, connected) =>
      response.statusCode === 200 ? resolve(connected) : reject(new Error("refused")),
    );
    tunnel.once("error", reject).end();
  });
  return new Promise((resolve, reject) => {
    const secure = connect({ socket, servername: host, ca: authority });
    let text = "";
    secure.on("data", (chunk: Buffer) => (text += chunk.toString()));
    secure.once("error", reject).once("end", () => resolve(text));
    secure.write(`POST /token HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n`);
    secure.write("content-length: 4\r\n\r\nbody");
  });
}

it("answers for its hosts over verified TLS and refuses every other", async () => {
  const otherHost = vi.fn();
  const standIn = await startSignInServiceStandIn({
    hosts: ["sign-in.example", "api.example"],
    answer: (request, body, response) => response.end(`${request.url} ${body}`),
    otherHost,
  });
  const unrelated = await startSignInServiceStandIn({
    hosts: ["sign-in.example"],
    answer: () => undefined,
    otherHost,
  });
  try {
    for (const host of ["sign-in.example", "api.example"])
      expect(await ask(standIn.proxy, host, standIn.certificate)).toContain("/token body");
    await expect(ask(standIn.proxy, "sign-in.example", unrelated.certificate)).rejects.toThrow();
    expect(otherHost).not.toHaveBeenCalled();
    await expect(ask(standIn.proxy, "other.example", standIn.certificate)).rejects.toThrow(
      "refused",
    );
    expect(otherHost).toHaveBeenCalledExactlyOnceWith("other.example:443");
  } finally {
    await Promise.all([standIn.close(), unrelated.close()]);
  }
});
