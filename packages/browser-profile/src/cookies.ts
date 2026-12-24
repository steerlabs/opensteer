import { z } from "zod";
import {
  BrowserCookieSchema,
  browserCookieIdentity,
  browserSiteCookieMatches,
  browserSiteDomain,
  browserSiteFromUrl,
  type BrowserCookie,
} from "@opensteer/browser-source-wire/site";

export { BrowserCookieSchema, type BrowserCookie };

const CdpCookieSchema = z.object({
  domain: z.string(),
  expires: z.number(),
  httpOnly: z.boolean(),
  name: z.string(),
  partitionKey: z
    .object({
      hasCrossSiteAncestor: z.boolean(),
      topLevelSite: z.url(),
    })
    .optional(),
  partitionKeyOpaque: z.boolean().optional(),
  path: z.string(),
  sameSite: z.enum(["Strict", "Lax", "None"]).optional(),
  secure: z.boolean(),
  value: z.string(),
});

export function browserCookieFromCdp(value: unknown): BrowserCookie {
  const cookie = CdpCookieSchema.parse(value);
  if (cookie.partitionKeyOpaque) throw new Error("Opaque cookie partitions cannot be saved.");
  return BrowserCookieSchema.parse({
    domain: cookie.domain,
    expires: cookie.expires,
    hostOnly: !cookie.domain.startsWith("."),
    httpOnly: cookie.httpOnly,
    name: cookie.name,
    ...(cookie.partitionKey
      ? {
          partitionKey: cookie.partitionKey.topLevelSite,
          partitionKeyHasCrossSiteAncestor: cookie.partitionKey.hasCrossSiteAncestor,
        }
      : {}),
    path: cookie.path,
    ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    secure: cookie.secure,
    value: cookie.value,
  });
}

export interface BrowserCdpCookie {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly url?: string;
  readonly expires?: number;
  readonly httpOnly: boolean;
  readonly path: string;
  readonly sameSite?: "Strict" | "Lax" | "None";
  readonly secure: boolean;
  readonly partitionKey?: { readonly hasCrossSiteAncestor: boolean; readonly topLevelSite: string };
}

export function browserCookieToCdp(cookie: BrowserCookie): BrowserCdpCookie {
  const hostOnly = cookie.hostOnly ?? !cookie.domain.startsWith(".");
  const hostname = cookie.domain.replace(/^\./u, "");
  return {
    ...(hostOnly
      ? { url: `${cookie.secure ? "https" : "http"}://${hostname}/` }
      : { domain: `.${hostname}` }),
    ...(cookie.expires >= 0 ? { expires: cookie.expires } : {}),
    httpOnly: cookie.httpOnly,
    name: cookie.name,
    ...(cookie.partitionKey
      ? {
          partitionKey: {
            // Previously saved snapshots carried only the site and used this value.
            // New snapshots always preserve the actual ancestor bit.
            hasCrossSiteAncestor: cookie.partitionKeyHasCrossSiteAncestor ?? true,
            topLevelSite: cookie.partitionKey,
          },
        }
      : {}),
    path: cookie.path,
    ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    secure: cookie.secure,
    value: cookie.value,
  };
}

/** Parses valid non-opaque CDP cookies into `BrowserCookie` records. */
export function browserCookiesFromCdp(rawCookies: readonly unknown[]): BrowserCookie[] {
  const parsed: BrowserCookie[] = [];
  for (const raw of rawCookies) {
    try {
      parsed.push(browserCookieFromCdp(raw));
    } catch {}
  }
  return parsed;
}

/** Unique schemeful sites represented by `cookies`. */
export function sitesFromCookies(cookies: readonly BrowserCookie[]): string[] {
  const sites = new Set<string>();
  for (const cookie of cookies) {
    try {
      const site = browserSiteFromUrl(
        cookie.partitionKey ?? `https://${cookie.domain.replace(/^\./u, "")}`,
      );
      if (browserSiteCookieMatches(site, cookie)) sites.add(site);
    } catch {}
  }
  return [...sites].sort();
}

/** Deduplicated cookies matching `site`'s exact scope. */
export function cookiesForSite(site: string, cookies: readonly BrowserCookie[]): BrowserCookie[] {
  const selected = new Map<string, BrowserCookie>();
  for (const cookie of cookies) {
    if (browserSiteCookieMatches(site, cookie)) selected.set(browserCookieIdentity(cookie), cookie);
  }
  return [...selected.values()];
}

/**
 * Groups `cookies` by schemeful site in O(n), deduplicating per-site cookie slots.
 * When `sites` is provided, returns entries for those exact deduplicated sorted sites;
 * otherwise returns every site represented by `cookies` in sorted order.
 */
export function cookiesBySite(
  cookies: readonly BrowserCookie[],
  sites?: readonly string[],
): [string, BrowserCookie[]][] {
  const byHost = new Map<string, BrowserCookie[]>();
  const discovered = sites ? null : new Set<string>();
  for (const cookie of cookies) {
    let site: string;
    try {
      site = browserSiteFromUrl(
        cookie.partitionKey ?? `https://${cookie.domain.replace(/^\./u, "")}`,
      );
    } catch {
      continue;
    }
    const host = browserSiteDomain(site);
    const bucket = byHost.get(host);
    if (bucket) bucket.push(cookie);
    else byHost.set(host, [cookie]);
    if (discovered && browserSiteCookieMatches(site, cookie)) discovered.add(site);
  }
  const targetSites = sites ? [...new Set(sites)].sort() : [...discovered!].sort();
  return targetSites.map((site) => {
    let host: string;
    try {
      host = browserSiteDomain(site);
    } catch {
      return [site, []];
    }
    return [site, cookiesForSite(site, byHost.get(host) ?? [])];
  });
}
