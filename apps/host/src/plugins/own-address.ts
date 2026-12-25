import { lookup } from "node:dns/promises";
import { isIP, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";
import { isLoopbackHostname } from "@opensteer/core";
import { isLocalAddress } from "@opensteer/plugin-engine-utils/url-policy";
import { ThisHomeAddressSet, type ThisHomeAddresses } from "@opensteer/shared/homeAddress";
import { withTimeout } from "@opensteer/shared/withTimeout";

/**
 * Tells whether a URL leads to this Home: by one of its names, or to any address this computer has,
 * on a port the Home listens on. `engine` is where the plugin engine's own product answers, if it
 * does.
 */
export function homeAddress(home: ThisHomeAddresses, engine?: string): (url: string) => boolean {
  const own = new ThisHomeAddressSet({
    ...home,
    origins: engine ? [...home.origins, engine] : home.origins,
  });
  return (url) => {
    if (own.includes(url)) return true;
    const { hostname, port, protocol } = new URL(url);
    return own.includes(`${protocol}//127.0.0.1${port ? `:${port}` : ""}`) && isHeldHere(hostname);
  };
}

/**
 * Whether a URL leads to the computer this runs on, at any port: by a reserved name or address, or
 * by one the computer has on a network, where whatever listens on every interface answers too.
 */
export function isThisComputer(url: string): boolean {
  const { hostname } = new URL(url);
  return isLoopbackHostname(hostname) || isLocalAddress(bare(hostname)) || isHeldHere(hostname);
}

/**
 * The same for a name that only turns out to lead here, for what connects by itself and can't be
 * refused at the connection. Undefined while nobody can look the name up: it may lead anywhere.
 */
export async function leadsToThisComputer(url: string): Promise<boolean | undefined> {
  if (isThisComputer(url)) return true;
  const { hostname } = new URL(url);
  if (isIP(bare(hostname))) return false;
  const found = await withTimeout(lookup(hostname, { all: true }), 3_000, {
    timeoutError: () => new Error("The name was not found in time"),
  }).catch(() => undefined);
  return found?.some(({ address, family }) =>
    isThisComputer(`http://${family === 6 ? `[${address}]` : address}`),
  );
}

const bare = (hostname: string) => hostname.replace(/^\[|\]$/gu, "");
/** This computer's addresses on its networks, each as a URL has it. */
let held = { readAt: Number.NEGATIVE_INFINITY, hosts: new Set<string>() };
/** Read once for all that one connection asks, which it does within a second. */
function isHeldHere(hostname: string): boolean {
  if (!isIP(bare(hostname))) return false;
  const now = performance.now();
  if (now - held.readAt > 1_000) {
    const found = Object.values(networkInterfaces()).flatMap((addresses) => addresses ?? []);
    held = { readAt: now, hosts: new Set(found.flatMap(({ address }) => hostsOf(address))) };
  }
  return held.hosts.has(hostname);
}
/** An IPv4 address stands in a URL as itself and written as an IPv6 one. */
const hostsOf = (address: string) =>
  isIPv6(address) ? [`[${address}]`] : [address, new URL(`http://[::ffff:${address}]`).hostname];
