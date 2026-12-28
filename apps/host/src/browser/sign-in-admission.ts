import { OpensteerError, isLoopbackHostname } from "@opensteer/core";
import { browserSiteDomain, browserSiteFromUrl } from "@opensteer/browser-profile/source-state";
import { BrowserSessionIdSchema, type BrowserSessionId } from "@opensteer/protocol";
import type { PersonalHostAccessRouteEnvelope } from "@opensteer/deployment-authority";
import { isUnderAppHostSuffix } from "@opensteer/shared/homeAddress";
import { thisHomeAddresses } from "./home-addresses.js";

/**
 * Sites no sign-in may reach: the sites of this Home's addresses (`thisHomeAddresses`). Cookies
 * are not scoped by port, so on a Personal Deployment every loopback site holds this Host's own
 * session cookie (and every local dev server's), not only the ports the Home listens on; the
 * sites of the Deployment's canonical origin and remote route hold it everywhere else. An agent
 * signed in there could approve its own Requests. So is the site of the Account it belongs to.
 * So are the sites that hold a networked Home's
 * apps (the site of every name under its app host suffix): each app's cookie lets a browser
 * open that app as the person.
 */
export function signInSiteRefusal(options: {
  readonly canonicalOrigin: string;
  readonly currentRoute: () => Promise<PersonalHostAccessRouteEnvelope | null>;
  readonly appHostSuffix?: string | undefined;
  readonly accountOrigins?: readonly string[] | undefined;
}): (site: string) => Promise<boolean> {
  const apps = options.appHostSuffix;
  return async (site) => {
    const host = browserSiteDomain(site);
    if (isLoopbackHostname(host) || host === "0.0.0.0" || host === "[::]") return true;
    // The apps' site is the suffix, a parent of it, or (under a private suffix) a name beneath it.
    if (
      apps &&
      (host === apps || isUnderAppHostSuffix(apps, host) || isUnderAppHostSuffix(host, apps))
    )
      return true;
    const route = await options.currentRoute();
    const home = thisHomeAddresses({
      canonicalOrigin: options.canonicalOrigin,
      routeOrigin: route?.document.route.origin,
      loopbackPorts: [],
    });
    return [...home.origins, ...(options.accountOrigins ?? [])].some(
      (origin) => ownSiteHost(origin) === host,
    );
  };
}

/** The site host of one of this Deployment's own origins, or null when it has none. */
function ownSiteHost(origin: string): string | null {
  try {
    return browserSiteDomain(browserSiteFromUrl(origin));
  } catch {
    // An origin with no site of its own (an intranet name) is not one any
    // sign-in can name either, so nothing needs refusing for it.
    return null;
  }
}

const maxAdmissionEntries = 10_000;

/**
 * Sliding-window limits kept in memory, so a restart forgets them. A call is
 * admitted only when every key is under its limit, and then counts against all.
 */
export function admitWithin(
  ledger: Map<string, number[]>,
  now: number,
  windowMs: number,
  limits: readonly (readonly [key: string, max: number])[],
): boolean {
  const recent = limits.map(
    ([key, max]) =>
      [key, max, (ledger.get(key) ?? []).filter((at) => now - at < windowMs)] as const,
  );
  if (recent.some(([, max, calls]) => calls.length >= max)) return false;
  const newKeys = new Set<string>();
  for (const [key] of recent) {
    if (!ledger.has(key)) newKeys.add(key);
  }
  if (ledger.size + newKeys.size > maxAdmissionEntries) {
    // Entries stay ordered by last admission, so with one window per ledger
    // every expired entry sits at the front. Prune expired entries only — never
    // drop a live rate-limit budget to make room for new callers.
    for (const [key, calls] of ledger) {
      const latest = calls[calls.length - 1];
      if (latest !== undefined && now - latest < windowMs) break;
      ledger.delete(key);
      if (ledger.size + newKeys.size <= maxAdmissionEntries) break;
    }
    if (ledger.size + newKeys.size > maxAdmissionEntries) return false;
  }
  for (const [key, , calls] of recent) {
    ledger.delete(key);
    ledger.set(key, [...calls, now]);
  }
  return true;
}

const signInWindowMs = 10 * 60_000;
const maxSignInsPerTargetSite = 3;
const maxSignInsPerRun = 30;

/** Bounds how often one Run may start sign-ins, per target and site and overall. */
export function admitSignIn(
  ledger: Map<string, number[]>,
  now: number,
  input: { readonly runId: string; readonly target: string; readonly site: string },
): boolean {
  return admitWithin(ledger, now, signInWindowMs, [
    [`site\0${input.target}\0${input.site}`, maxSignInsPerTargetSite],
    [`run\0${input.runId}`, maxSignInsPerRun],
  ]);
}

export function parseSignInSite(input: string): string {
  try {
    return browserSiteFromUrl(input);
  } catch (error) {
    throw new OpensteerError({
      code: "bad_request",
      message: error instanceof Error ? error.message : "Choose one website.",
    });
  }
}

export function parseSignInSessionId(input: string): BrowserSessionId {
  const parsed = BrowserSessionIdSchema.safeParse(input);
  if (!parsed.success) {
    throw new OpensteerError({ code: "bad_request", message: "Browser Session ID is invalid." });
  }
  return parsed.data;
}
