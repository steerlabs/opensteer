import { classifyHost, isPublicRoutableHost } from "@better-auth/core/utils/host";
import { computeDiscoveryUrl } from "@better-auth/sso";
import { lookup } from "node:dns/promises";
import type { CompanyOidcConfig } from "./company-sign-in.js";

/** One address of a provider, by what it is for. */
export type ProviderAddress = readonly [use: string, url: string];

export function discoveryAddress(issuer: string): ProviderAddress {
  return ["discovery", computeDiscoveryUrl(issuer)];
}

/** Every address of a provider that a sign-in or this command uses. */
export function providerAddresses(config: CompanyOidcConfig): ProviderAddress[] {
  return [
    discoveryAddress(config.issuer),
    ["authorization", config.authorizationEndpoint],
    ["token", config.tokenEndpoint],
    ["keys", config.jwksEndpoint],
    ...(config.userInfoEndpoint ? [["user info", config.userInfoEndpoint] as const] : []),
  ];
}

/**
 * Why the Account can't use one of these addresses, as a sentence for the operator; null when it
 * can use them all. This is the sign-in plugin's own rule, which refuses a private address, or a
 * name that leads to one, at every sign-in: the Account is on the internet, and nobody may have
 * it call into its own network. A name that can't be looked up is no use to a sign-in either.
 */
export async function unreachableProvider(
  addresses: readonly ProviderAddress[],
): Promise<string | null> {
  for (const [use, url] of addresses) {
    const why = await unreachable(new URL(url).hostname);
    if (why) return `The provider's ${use} address ${url} can't be used: ${why}.`;
  }
  return null;
}

async function unreachable(host: string): Promise<string | null> {
  if (!isPublicRoutableHost(host)) return `${host} is not on the internet`;
  if (classifyHost(host).literal !== "fqdn") return null;
  let found: { readonly address: string }[];
  try {
    found = await lookup(host, { all: true });
  } catch (error) {
    return `${host} can't be looked up (${(error as NodeJS.ErrnoException).code ?? "no answer"})`;
  }
  const inside = found.find(({ address }) => !isPublicRoutableHost(address));
  return inside ? `${host} leads to ${inside.address}, which is not on the internet` : null;
}
