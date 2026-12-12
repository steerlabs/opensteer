import {
  allowedScopes,
  type FirstPartyOAuthClient,
  type FirstPartyOAuthClientId,
  type OAuthTokenServer,
} from "../contracts/oauth.ts";
import { intersectCredentialHosts } from "@opensteer/plugin-host/credentials";

/** An automatic sign-in must identify one operator client. The owner can still use their own. */
export function selectFirstPartyOAuthClient(
  clients: Iterable<FirstPartyOAuthClient>,
  discovered: {
    readonly grant: string;
    readonly server: OAuthTokenServer;
    readonly scopes: readonly string[];
    readonly scopesAdvertised?: true | undefined;
  },
  hosts: readonly string[],
  brokerAvailable: boolean,
  reconnecting?: FirstPartyOAuthClientId,
  managedProvider?: string,
) {
  if (discovered.grant !== "authorization_code") return undefined;
  const { server } = discovered;
  const same = (declared: string | undefined, configured: string) =>
    declared !== undefined && new URL(declared).href === new URL(configured).href;
  let match: { client: FirstPartyOAuthClient; scopes: readonly string[] } | undefined;
  for (const client of clients) {
    if (client.broker !== undefined && !brokerAvailable) continue;
    if (client.unlisted === true && client.id !== reconnecting) continue;
    if (
      managedProvider === undefined
        ? client.requiresExplicitSelection === true && client.id !== reconnecting
        : client.broker?.provider !== managedProvider
    )
      continue;
    if (
      !same(server.authorization_endpoint, client.server.authorizationUrl) ||
      !same(server.token_endpoint, client.server.tokenUrl)
    )
      continue;
    // Use the same host pattern semantics as managed-token delivery.
    if (
      client.broker !== undefined &&
      (hosts.length === 0 ||
        !hosts.every((host) =>
          intersectCredentialHosts([host], client.placement.hosts).includes(host.toLowerCase()),
        ))
    )
      continue;
    const allowed = allowedScopes(client);
    const advertised =
      managedProvider === undefined &&
      discovered.scopesAdvertised === true &&
      discovered.scopes.length > 0;
    const scopes = advertised
      ? discovered.scopes.filter((scope) => allowed.includes(scope))
      : discovered.scopes.length === 0
        ? client.defaultScopes
        : discovered.scopes;
    if (advertised ? scopes.length === 0 : !scopes.every((scope) => allowed.includes(scope)))
      continue;
    if (match !== undefined) return undefined;
    match = { client, scopes };
  }
  return match;
}
