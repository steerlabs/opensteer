import { createServer } from "node:http";
import { Socket, type AddressInfo, type LookupFunction } from "node:net";
import * as Undici from "@effect/platform-node/Undici";
import { expect, it, vi, type TestContext } from "vitest";
import { awayFrom, DestinationRefused, type OwnAddress } from "./safe-fetch.ts";

/** A service on this computer, and how often anybody knocked at it. */
const listen = async (test: TestContext, host: string) => {
  let knocks = 0;
  const server = createServer((_request, response) => response.end("heard")).on(
    "connection",
    () => knocks++,
  );
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  test.onTestFinished(() => void server.close().closeAllConnections());
  return { port: (server.address() as AddressInfo).port, knocks: () => knocks };
};
/** Asks a URL, with every name leading to `address`. */
const asking = (test: TestContext, own: OwnAddress) => {
  let address = "";
  const resolve = ((_name, options, answer) => {
    const family = address.includes(":") ? 6 : 4;
    if (options.all) answer(null, [{ address, family }]);
    else answer(null, address, family);
  }) as LookupFunction;
  const dispatcher = new Undici.Agent({ connect: awayFrom(own, resolve) });
  test.onTestFinished(() => dispatcher.destroy());
  return async (url: string, leadsTo = "") => {
    address = leadsTo;
    const answer = await Undici.request(url, { dispatcher, headers: { connection: "close" } });
    return answer.body.text();
  };
};
const at =
  (port: number, hostname = "127.0.0.1"): OwnAddress =>
  (url) =>
    new URL(url).host === `${hostname}:${port}`;

/** Run where Undici's sockets say whom they reached, and on Windows, where they do not. */
export function safeFetchCases(): void {
  it("needs nothing of the socket, which on Windows does not say whom it reached", async (test) => {
    // What Node has there once a socket was set up before its name was looked up, as Undici does.
    const silent = Socket.prototype as unknown as { _getpeername: () => { address?: string } };
    vi.spyOn(silent, "_getpeername").mockReturnValue({ address: "" });
    const home = await listen(test, "127.0.0.1");
    const beside = await listen(test, "127.0.0.1");
    const ask = asking(test, at(home.port));
    expect(await ask(`http://crm.acme.test:${beside.port}`, "127.0.0.1")).toBe("heard");
    await expect(ask(`http://crm.acme.test:${home.port}`, "127.0.0.1")).rejects.toBeInstanceOf(
      DestinationRefused,
    );
    expect(home.knocks()).toBe(0);
  });

  it("knows the host's own address however it is written, before it knocks", async (test) => {
    const home = await listen(test, "127.0.0.1");
    const ask = asking(test, at(home.port));
    for (const address of [
      "127.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      // Where a system sends a connection to no address in particular.
      "0.0.0.0",
      "::ffff:0.0.0.0",
    ]) {
      const literal = address.includes(":") ? `[${address}]` : address;
      for (const asked of [
        ask(`http://crm.acme.test:${home.port}`, address),
        ask(`http://${literal}:${home.port}`),
      ])
        await expect(asked, address).rejects.toBeInstanceOf(DestinationRefused);
    }
    const ask6 = asking(test, at(home.port, "[::1]"));
    for (const asked of [
      ask6(`http://crm.acme.test:${home.port}`, "::"),
      ask6(`http://[::]:${home.port}`),
    ])
      await expect(asked).rejects.toBeInstanceOf(DestinationRefused);
    expect(home.knocks()).toBe(0);
  });

  it("asks with the port a connection goes to, also where the URL leaves it out", async (test) => {
    const asked: string[] = [];
    const ask = asking(test, (url) => (asked.push(url), url.includes("[fd00::20]")));
    for (const url of [
      "http://crm.acme.test",
      "https://crm.acme.test",
      "https://crm.acme.test:8443",
    ])
      await expect(ask(url, "fd00::20%en0")).rejects.toBeInstanceOf(DestinationRefused);
    expect(asked.filter((url) => url.includes("fd00"))).toEqual([
      "http://[fd00::20]:80",
      "http://[fd00::20]:443",
      "http://[fd00::20]:8443",
    ]);
  });

  it("reaches an IPv6 address that is not the host's", async (test) => {
    const service = await listen(test, "::1");
    const ask = asking(test, () => false);
    expect(await ask(`http://[::1]:${service.port}`)).toBe("heard");
  });

  it("refuses an address nobody can read, and lets no question throw into the socket", async (test) => {
    const service = await listen(test, "127.0.0.1");
    const url = `http://crm.acme.test:${service.port}`;
    const ask = asking(test, () => false);
    for (const address of ["", "nonsense", "1.2.3.4.5"])
      await expect(ask(url, address), address).rejects.toBeInstanceOf(DestinationRefused);
    const throwing = asking(test, (asked) => {
      if (new URL(asked).hostname === "127.0.0.1") throw new Error("No answer");
      return false;
    });
    await expect(throwing(url, "127.0.0.1")).rejects.toBeInstanceOf(DestinationRefused);
    expect(service.knocks()).toBe(0);
  });
}
