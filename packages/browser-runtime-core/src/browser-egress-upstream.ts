/** No address longer than this, whatever the URL parser would take. */
export const maximumUpstreamUrlLength = 1024;

/** `https://host:port` with no user info, path, query or fragment, and a port that is not 0. */
export function parseBrowserEgressUpstreamUrl(
  value: string,
): { readonly text: string; readonly hostname: string; readonly port: number } | undefined {
  const text = value.trim();
  if (text.length > maximumUpstreamUrlLength) return undefined;
  const url = URL.parse(text);
  if (!/^https:\/\/(?:\[[^\]]+\]|[^:/?#@\\\s]+):[0-9]+$/iu.test(text) || !url || url.port === "0")
    return undefined;
  return { text, hostname: url.hostname.replace(/^\[|\]$/gu, ""), port: Number(url.port || 443) };
}

/** A credential the proxy accepts: not blank, and (for a username) no colon. */
export function browserEgressCredentialAccepted(value: string, kind: "username" | "password") {
  return !!value.trim() && !(kind === "username" && value.includes(":"));
}
