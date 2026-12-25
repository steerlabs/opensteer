/** Node HTTP adapter with connection-time destination checks. */
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Undici from "@effect/platform-node/Undici";
import { lookup as systemLookup } from "node:dns";
import { isIP, isIPv6, type LookupFunction } from "node:net";
import { Effect } from "effect";
import ipaddr from "ipaddr.js";
import { DestinationRefused, safeLookup, type AddressLookup } from "./safe-dns.ts";
import type { UrlPolicy } from "./url-policy.ts";

export { safeLookup, DestinationRefused, type AddressLookup } from "./safe-dns.ts";

/** Whether a URL leads where a caller may not go: to the host itself, by a name or by an IP address. */
export type OwnAddress = (url: string) => boolean;

/**
 * An IP address as a URL has the one a connection to it comes to: IPv4 also where it is written as
 * IPv6, a link-local one without its interface, and for no address in particular this computer,
 * where every system takes such a connection. Throws for what is no address.
 */
const hostOf = (address: string) => {
  const ip = ipaddr.process(address.replace(/%.*$/su, ""));
  const none = ip.range() === "unspecified";
  if (ip.kind() === "ipv4") return none ? "127.0.0.1" : ip.toString();
  return none ? "[::1]" : `[${ip.toString()}]`;
};

/**
 * Connects anywhere but where `own` says, at every connection. It asks of the name and of each
 * address the name has now, with the port, before any of them is tried: so no name leads there,
 * however it resolves and whenever that changes, and nobody learns what listens. Nothing is asked of
 * the socket: on Windows it may not say whom it reached.
 */
export const awayFrom = (
  own: OwnAddress,
  resolve = systemLookup as LookupFunction,
): Undici.buildConnector.connector => {
  /** What nobody can read or answer for is refused: nothing may throw into a socket's events. */
  const refused = (url: () => string) => {
    try {
      return own(url());
    } catch {
      return true;
    }
  };
  const leadsThere = (address: string, port: string) =>
    refused(() => `http://${hostOf(address)}:${port}`);
  /** A lookup isn't told the port, so each port has its connector. */
  const connectors = new Map<string, Undici.buildConnector.connector>();
  const connectorTo = (port: string) => {
    const connector =
      connectors.get(port) ??
      Undici.buildConnector({
        lookup: (hostname, options, callback) =>
          resolve(hostname, options, (error, found, family) => {
            const addresses = Array.isArray(found) ? found.map(({ address }) => address) : [found];
            if (!error && addresses.some((address) => leadsThere(address, port)))
              return callback(new DestinationRefused(hostname), []);
            callback(error, found, family);
          }),
      });
    connectors.set(port, connector);
    return connector;
  };
  return (options, callback) => {
    const { hostname, protocol } = options;
    const port = options.port || (protocol === "https:" ? "443" : "80");
    // An address in a URL is never looked up. Undici gives an IPv6 one without its brackets.
    const name = isIPv6(hostname) ? `[${hostname}]` : hostname;
    if (
      refused(() => `${protocol}//${name}:${port}`) ||
      (isIP(hostname) !== 0 && leadsThere(hostname, port))
    )
      return callback(new DestinationRefused(hostname), null);
    return connectorTo(port)(options, callback);
  };
};

/** One Undici agent for the host process, destroyed with the scope that built it. */
export const safeDispatcher = (policy: UrlPolicy, resolve?: AddressLookup, own?: OwnAddress) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const lookup = safeLookup(policy, resolve);
      return new Undici.Agent({ connect: own ? awayFrom(own, lookup) : { lookup } });
    }),
    (agent) => Effect.promise(() => agent.destroy()),
  );

/**
 * An `HttpClient` that refuses a private destination at connect time. Node hosts only. The
 * agent lives for the caller's scope, which is the host process, not one request. With `own` it
 * never reaches the host itself either; see `awayFrom`.
 */
export const safeHttpClient = (policy: UrlPolicy, resolve?: AddressLookup, own?: OwnAddress) =>
  Effect.flatMap(safeDispatcher(policy, resolve, own), (dispatcher) =>
    Effect.provideService(NodeHttpClient.makeUndici, NodeHttpClient.Dispatcher, dispatcher),
  );
