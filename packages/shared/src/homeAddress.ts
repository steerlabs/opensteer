/**
 * The addresses of one Home, as data. The Host is the authority for them (`apps/host`
 * `home-addresses.ts`): the Home's canonical origin, its current remote route's origin, the
 * loopback ports it listens on itself, and a networked Home's app host suffix. Any loopback host
 * on one of those ports is this Home, its apps' `<appkey>.localhost` among them; a loopback
 * address on any other port (a Run's dev server) is not. Every name under the app host suffix is
 * this Home's too: its app gateway answers it, as it answers `<appkey>.localhost` on a Mac.
 */
export interface ThisHomeAddresses {
  readonly origins: readonly string[];
  readonly loopbackPorts: readonly number[];
  readonly appHostSuffix?: string | undefined;
  /**
   * The Account this Home belongs to, its sign-in and its portal: where the person lets apps in,
   * and buys and deletes what is theirs. No address of the Home's. The person uses its pages in any
   * browser, and no agent does (`isPersons`). Whole origins, as a script on any page of one could
   * ask for its others.
   */
  readonly accountOrigins?: readonly string[] | undefined;
}

/**
 * The one wire form of a Home's addresses, for every ticket, frame and command that carries them;
 * undefined when the Home has none to tell.
 */
export function homeAddressesOnWire(home: ThisHomeAddresses):
  | {
      origins: string[];
      loopbackPorts: number[];
      appHostSuffix?: string;
      accountOrigins?: string[];
    }
  | undefined {
  if (
    !home.origins.length &&
    !home.loopbackPorts.length &&
    !home.appHostSuffix &&
    !home.accountOrigins?.length
  )
    return undefined;
  return {
    origins: [...home.origins],
    loopbackPorts: [...home.loopbackPorts],
    ...(home.appHostSuffix ? { appHostSuffix: home.appHostSuffix } : {}),
    ...(home.accountOrigins?.length ? { accountOrigins: [...home.accountOrigins] } : {}),
  };
}

/** No address is this Home's: what a browser holds before the Home has told it. */
export const noHomeAddresses: ThisHomeAddresses = Object.freeze({
  origins: Object.freeze([]),
  loopbackPorts: Object.freeze([]),
});

/**
 * The one test for "this is an address of this Home". A URL or origin that parses (per WHATWG URL
 * rules) to one of the Home's origins, or to a loopback host on one of its own ports, including
 * inside `view-source:`, `blob:` and `filesystem:` wrappers. A tab an agent drives may not be on
 * such an address; rule 1 decides it (`resource-access.ts` `authorizePageAddress`) and every
 * browser asks this same test at its doors, listed in `ThisHomeAddressSet`.
 */
export function isThisHomeAddress(value: unknown, home: ThisHomeAddresses): boolean {
  return new ThisHomeAddressSet(home).includes(value);
}

/**
 * One Home's addresses, prepared once so the test is cheap where it runs often.
 *
 * Two questions are asked of it:
 * 1. `includesReported`: is it this Home's? A browser the Home owns loads such a page for nobody,
 *    the person included, and so never holds the Home's session cookie: Electron
 *    (`browser-session-policy.ts`) and the browser runtime (`playwright-launcher.ts`).
 * 2. `isPersons`: does the person act as themselves there, at the Home or the Account? No agent
 *    meets such a page. The router every agent's work passes asks it, whatever browser is behind
 *    (`portable-session-cdp-router.ts`, `own-pages.ts`), at the doors `isExtensionUrl` lists, and
 *    for cookies; so do the runtime's own commands (`controller.ts`) and the Home for a tab's
 *    address (`resource-access.ts` `authorizePageAddress`, called by `tab-authority.ts`).
 */
export class ThisHomeAddressSet {
  readonly #origins: ReadonlySet<string>;
  readonly #ports: ReadonlySet<number>;
  readonly #appHostSuffix: string | undefined;
  readonly #accountOrigins: ReadonlySet<string>;
  /** Hosts whose cookies are the person's sign-in at the Account or the Home. */
  readonly #cookieHosts: ReadonlySet<string>;
  /** Substrings one of the Home's addresses must contain, in a browser's canonical form. */
  readonly #needles: readonly string[];
  /** The Account's hosts: what one of its addresses contains in that form. */
  readonly #accountNeedles: readonly string[];

  constructor(home: ThisHomeAddresses) {
    const origins = new Set<string>();
    const needles = new Set<string>();
    for (const value of home.origins) {
      const origin = canonicalOrigin(value);
      if (!origin) continue;
      origins.add(origin);
      // The host with its port, and alone: `home.example.com.:8443` holds only the latter.
      needles.add(new URL(origin).host);
      needles.add(new URL(origin).hostname);
    }
    const ports = new Set(home.loopbackPorts.filter((port) => Number.isInteger(port) && port > 0));
    for (const port of ports) {
      if (port === 80 || port === 443) for (const host of loopbackNeedles) needles.add(host);
      else needles.add(`:${port}`);
    }
    // An app's address, never an origin of the Home's own pages: `origins` stays exact.
    const suffix =
      home.appHostSuffix !== undefined && isAppHostSuffix(home.appHostSuffix)
        ? home.appHostSuffix
        : undefined;
    if (suffix) needles.add(suffix);
    this.#origins = origins;
    this.#ports = ports;
    this.#appHostSuffix = suffix;
    this.#needles = [...needles];
    this.#accountOrigins = new Set(
      (home.accountOrigins ?? []).flatMap((value) => canonicalOrigin(value) ?? []),
    );
    this.#accountNeedles = [...this.#accountOrigins].map((origin) => new URL(origin).hostname);
    // On loopback a cookie is every local server's (M4), a developer's own included, and the
    // Home's is in no browser it owns: none of its pages loads there.
    this.#cookieHosts = new Set(
      [...origins, ...this.#accountOrigins]
        .map((origin) => new URL(origin).hostname)
        .filter((host) => !isLoopbackUrlHostname(host)),
    );
  }

  /** There is no address to look for. */
  get empty(): boolean {
    return this.#needles.length === 0 && this.#accountOrigins.size === 0;
  }

  /**
   * Whether an address is one where the person acts as themselves: this Home's, or the Account's.
   * No agent is given such a page, its cookies or its requests, in any browser
   * (`@opensteer/browser-core` `OwnPages`), while the person uses it as any other.
   */
  isPersons(value: unknown): boolean {
    if (this.includesReported(value)) return true;
    if (this.empty || typeof value !== "string") return false;
    const lower = value.toLowerCase();
    if (!this.personsNeedles.some((needle) => lower.includes(needle))) return false;
    return isAt(value, this.#accountOrigins, this.#cookieHosts, 0);
  }

  /** Whether a cookie set or deleted for this domain is sent to one of those sites too. */
  reachesPersonsCookies(domain: string): boolean {
    const host = domain.trim().toLowerCase().replace(/^\./u, "").replace(/\.$/u, "");
    if (host === "") return false;
    const apps = this.#appHostSuffix ? [`.${this.#appHostSuffix.replace(/^\./u, "")}`] : [];
    return (
      this.hasPersonsCookies(host) ||
      [...this.#cookieHosts, ...apps].some((site) => site.endsWith(`.${host}`))
    );
  }

  /** Whether a cookie of this domain (as a browser reports it) is the person's sign-in there. */
  hasPersonsCookies(domain: string): boolean {
    const host = domain.trim().toLowerCase().replace(/^\./u, "").replace(/\.$/u, "");
    return (
      this.#cookieHosts.has(host) ||
      (this.#appHostSuffix !== undefined && isUnderAppHostSuffix(host, this.#appHostSuffix))
    );
  }

  /** The Home's origins, normalized; what a browser blocks requests to. */
  get origins(): readonly string[] {
    return [...this.#origins];
  }

  /**
   * Substrings every address of this Home contains in the form a browser reports it (any port,
   * a trailing dot, userinfo, a default port the browser leaves out): a prefilter a browser can
   * apply cheaply, wider than the set. The set itself (`includesReported`) decides each one.
   */
  get reportedNeedles(): readonly string[] {
    return this.#needles;
  }

  /** As `reportedNeedles`, for every address `isPersons` may hold. */
  get personsNeedles(): readonly string[] {
    return [...this.#needles, ...this.#accountNeedles];
  }

  /** The loopback ports that are this Home's. */
  get loopbackPorts(): readonly number[] {
    return [...this.#ports];
  }

  /** A networked Home's app host suffix, when it has one. */
  get appHostSuffix(): string | undefined {
    return this.#appHostSuffix;
  }

  /** The Account's origins, when the Home belongs to one. */
  get accountOrigins(): readonly string[] {
    return [...this.#accountOrigins];
  }

  /** The data form, for the wire. */
  toJSON(): ThisHomeAddresses {
    return {
      origins: this.origins,
      loopbackPorts: this.loopbackPorts,
      ...(this.#appHostSuffix ? { appHostSuffix: this.#appHostSuffix } : {}),
      ...(this.#accountOrigins.size ? { accountOrigins: this.accountOrigins } : {}),
    };
  }

  /** Any address, as an agent or a page wrote it: always parsed. */
  includes(value: unknown): boolean {
    if (this.empty || typeof value !== "string") return false;
    return this.#matches(value, 0);
  }

  /**
   * An address in the canonical form a browser reports (a target's, frame's or tab's URL): parsed
   * only when it could be one, so the person's own agents pay one string scan on these paths.
   */
  includesReported(value: unknown): boolean {
    if (this.empty || typeof value !== "string") return false;
    const lower = value.toLowerCase();
    if (!this.#needles.some((needle) => lower.includes(needle))) return false;
    return this.#matches(value, 0);
  }

  #matches(value: string, depth: number): boolean {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    if (
      depth < 4 &&
      (url.protocol === "view-source:" ||
        url.protocol === "blob:" ||
        url.protocol === "filesystem:")
    )
      return this.#matches(url.pathname, depth + 1);
    const scheme =
      url.protocol === "ws:" ? "http:" : url.protocol === "wss:" ? "https:" : url.protocol;
    if (scheme !== "http:" && scheme !== "https:") return false;
    const port = url.port ? Number(url.port) : scheme === "https:" ? 443 : 80;
    // A fully qualified spelling (`home.example.com.`) names the same host.
    const hostname = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
    if (this.#origins.has(`${scheme}//${hostname}${url.port ? `:${url.port}` : ""}`)) return true;
    // The gateway's own test of what it answers as an app, at any port.
    if (this.#appHostSuffix && isUnderAppHostSuffix(url.hostname, this.#appHostSuffix)) return true;
    return this.#ports.has(port) && isLoopbackUrlHostname(url.hostname);
  }

  /**
   * Regular expressions (RE2 syntax, for a browser's request rules) that match a request URL, in
   * the canonical form a browser gives one, exactly when it is one of this Home's addresses over
   * http(s) or ws(s): each origin, and every loopback spelling on each of the Home's ports. Built
   * from the same loopback list as this test, so a browser blocks what the predicate refuses.
   */
  requestPatterns(): string[] {
    const userinfo = "(?:[^/?#@]*@)?";
    const end = "(?:[/?#]|$)";
    const patterns: string[] = [];
    for (const origin of this.#origins) {
      const url = new URL(origin);
      const secure = url.protocol === "https:";
      const schemes = secure ? "(?:https|wss)" : "(?:http|ws)";
      const port = url.port ? `:${url.port}` : `(?::${secure ? 443 : 80})?`;
      patterns.push(`^${schemes}://${userinfo}${escapeRegex(url.hostname)}\\.?${port}${end}`);
    }
    if (this.#appHostSuffix)
      patterns.push(
        `^(?:https?|wss?)://${userinfo}(?:[^/?#@:]+\\.)+${escapeRegex(this.#appHostSuffix)}\\.?(?::[0-9]+)?${end}`,
      );
    return [...patterns, ...this.loopbackRequestPatterns()];
  }

  /**
   * The patterns for every loopback spelling on each of the Home's own ports: where a Home on this
   * computer answers, and where its session cookie comes from.
   */
  loopbackRequestPatterns(): string[] {
    const userinfo = "(?:[^/?#@]*@)?";
    const end = "(?:[/?#]|$)";
    const patterns: string[] = [];
    // One pattern per spelling: a browser compiles each rule's pattern within a small budget.
    for (const port of this.#ports)
      for (const spelling of loopbackSpellings) {
        const host = `${spelling}\\.?`;
        patterns.push(`^(?:https?|wss?)://${userinfo}${host}:${port}${end}`);
        if (port === 80) patterns.push(`^(?:http|ws)://${userinfo}${host}${end}`);
        if (port === 443) patterns.push(`^(?:https|wss)://${userinfo}${host}${end}`);
      }
    return patterns;
  }
}

/**
 * Every spelling of a loopback host as a browser serializes it: `localhost` and its subdomains,
 * `127.0.0.0/8`, `[::1]`, an IPv4-mapped loopback address, the unspecified addresses a browser
 * connects to locally, each with or without a trailing dot. The one list the predicate and the
 * request patterns share.
 */
const loopbackSpellings = [
  "localhost",
  "(?:[a-z0-9-]+\\.)+localhost",
  "127\\.[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3}",
  "0\\.0\\.0\\.0",
  "\\[::1\\]",
  "\\[::\\]",
  "\\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\\]",
  "\\[::ffff:0:0\\]",
];
const loopbackHostname = new RegExp(`^(?:${loopbackSpellings.join("|")})\\.?$`, "u");

/**
 * A URL on this machine's loopback, whatever its port: what the Home's own session cookie reaches
 * on a Mac, where cookies are kept by host and not by port (M4). On a Cloud Computer or a Linux
 * Home that cookie is `__Host-` on the canonical HTTPS origin and reaches no other host.
 */
export function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
    return loopbackHostname.test(url.hostname);
  } catch {
    return false;
  }
}

/**
 * This Home's own sign-in cookies, by name: its session (`opensteer.session`, and
 * `__Host-opensteer.session` on HTTPS), its sign-in admission and sign-in state (`__Host-` on
 * HTTPS), an integration authorization's binding, and its app gateway's cookie
 * (`__Host-opensteer-app`, which opens an app as the person). What lets a browser act as the
 * person at the Home; no other site's cookie is named so.
 */
export const homeSessionCookieNamePattern =
  /^(?:__Host-|__Secure-)?opensteer(?:\.session|\.admission|\.state|\.dont_remember|-app|_integration_authorization_[0-9a-f_]+)$/u;

export function isHomeSessionCookieName(name: string): boolean {
  return homeSessionCookieNamePattern.test(name.trim());
}

/** What a browser the Home owns shows in place of one of the Home's pages (G1). */
export const homeElsewhereText =
  "This is your Opensteer Home. Open it in the Opensteer app or in your own browser.";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const loopbackNeedles = ["localhost", "127.", "[::1]", "[::ffff:", "0.0.0.0", "[::]"];

/**
 * Whether an address is on one of these origins, or at any port or scheme of one of these hosts,
 * which a browser sends the same cookies: its web sockets and a wrapper's inner address included.
 */
function isAt(
  value: string,
  origins: ReadonlySet<string>,
  hosts: ReadonlySet<string>,
  depth: number,
): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (depth < 4 && ["view-source:", "blob:", "filesystem:"].includes(url.protocol))
    return isAt(url.pathname, origins, hosts, depth + 1);
  const scheme =
    url.protocol === "ws:" ? "http:" : url.protocol === "wss:" ? "https:" : url.protocol;
  const host = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
  if (scheme !== "http:" && scheme !== "https:") return false;
  return hosts.has(host) || origins.has(`${scheme}//${host}${url.port ? `:${url.port}` : ""}`);
}

function canonicalOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * A hostname as WHATWG URL serializes it (lower case, IPv4 in dotted decimal, IPv6 compressed in
 * brackets) that reaches this machine: `localhost` and its subdomains, `127.0.0.0/8`, `[::1]`, an
 * IPv4-mapped loopback address, and the unspecified addresses a browser connects to locally
 * (`[::ffff:0:0]` among them), with or without a trailing dot.
 */
function isLoopbackUrlHostname(hostname: string): boolean {
  return loopbackHostname.test(hostname);
}

/**
 * (The app host matcher's parts live here, where nothing is imported, because the Chrome extension
 * bundles this file; `appFrame.ts` holds the matcher and re-exports them.)
 *
 * A networked Home's app host suffix (`OPENSTEER_HOME_APP_HOST_SUFFIX`): a lowercase DNS name of
 * two or more labels whose last starts with a letter (so never an address; the machine's
 * `valid_hostname` in deploy/home), with no scheme, port or leading or trailing dot, short enough that
 * `<appkey>.<suffix>` is still a DNS name.
 */
export function isAppHostSuffix(value: string): boolean {
  return (
    value.length <= 253 - 27 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value)
  );
}

/** A host as a request, a certificate question or a URL names it: lower case, one trailing dot dropped. */
export function appHostName(authority: string): string {
  const host = authority.toLowerCase();
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

/**
 * Whether a host is addressed under a Home's app host suffix at all, whatever follows: such a
 * request is the app gateway's to answer or refuse, never one of the Home's own routes, and a
 * browser the Home owns does not load it as an ordinary page.
 */
export function isUnderAppHostSuffix(authority: string, suffix: string): boolean {
  return appHostName(authority.replace(/:\d*$/u, "")).endsWith(`.${suffix}`);
}
