import { parse } from "tldts";

export type NavigationInput =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid" }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "search"; readonly query: string };

const addressScheme =
  /^(?:about|blob|data|file|https?|javascript|mailto|sms|tel|[a-z][a-z0-9+.-]*(?=:\/\/)):/iu;

export function parseNavigationInput(value: string): NavigationInput {
  const trimmed = value.trim();
  if (!trimmed) return { kind: "empty" };
  const ipv6 = /^([0-9a-f:]+)([/?#].*)?$/iu.exec(trimmed);
  if (ipv6 && (ipv6[1]!.match(/:/gu)?.length ?? 0) >= 2) {
    const address = navigationUrl(`http://[${ipv6[1]}]${ipv6[2] ?? ""}`);
    if (address.kind === "url") return address;
  }
  const portMatch = /^(?:\[[^\]]+\]|[^/:\s]+):(\d+)(?:[/?#]|$)/u.exec(trimmed);
  const explicitPort = portMatch !== null;
  const isHttpsPort = portMatch?.[1] === "443";
  const hasScheme = /^[a-z][a-z0-9+.-]*:/iu.test(trimmed) && !explicitPort;
  // "define: ennui" is a search. What names an address stays one, a space in it or not: a search is
  // also sent out for suggestions as it is typed.
  const spaced = /\s/u.test(trimmed);
  if (hasScheme && (!spaced || addressScheme.test(trimmed))) return navigationUrl(trimmed);
  if (spaced) return { kind: "search", query: trimmed };
  let url: URL;
  try {
    url = new URL(`https://${trimmed}`);
  } catch {
    return { kind: "search", query: trimmed };
  }
  const host = url.hostname;
  const localhost = host === "localhost" || host.endsWith(".localhost");
  const localNetwork =
    !host.startsWith(".") &&
    !host.includes("..") &&
    (host.endsWith(".local") || host.endsWith(".internal"));
  const parsedHost = host.startsWith("[") ? null : parse(host);
  const ip = parsedHost === null || parsedHost.isIp;
  const knownTld = host.includes(".") && (parsedHost?.isIcann ?? false);
  if (!localhost && !localNetwork && !ip && !explicitPort && !knownTld)
    return { kind: "search", query: trimmed };
  const scheme = isHttpsPort
    ? "https"
    : localhost || localNetwork || ip || explicitPort
      ? "http"
      : "https";
  return navigationUrl(`${scheme}://${trimmed}`);
}

function navigationUrl(value: string): NavigationInput {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      ? { kind: "url", url: url.toString() }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

export function webSearchUrl(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}
export function normalizeNavigationInput(value: string): string | null {
  const parsed = parseNavigationInput(value);
  return parsed.kind === "url"
    ? parsed.url
    : parsed.kind === "search"
      ? webSearchUrl(parsed.query)
      : null;
}
