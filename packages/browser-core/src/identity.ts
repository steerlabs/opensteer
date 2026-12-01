export interface BrowserUserAgentMetadata {
  readonly brands: readonly { readonly brand: string; readonly version: string }[];
  readonly fullVersionList: readonly { readonly brand: string; readonly version: string }[];
  readonly fullVersion: string;
  readonly platform: string;
  readonly platformVersion: string;
  readonly architecture: string;
  readonly model: string;
  readonly mobile: boolean;
  readonly bitness: string;
}

export interface BrowserIdentity {
  readonly userAgent: string;
  readonly clientHints: { readonly brands: string; readonly platform: string } | undefined;
  readonly userAgentMetadata: BrowserUserAgentMetadata | undefined;
}

export interface BrowserSystemIdentity {
  readonly architecture: string;
  readonly bitness: string;
  readonly platformVersion: string;
  readonly fullVersion?: string;
}

// Chromium seeds its GREASE brand from the major version: two consecutive
// separators from this list around "A", a version from the second list, and
// the pair's order from the major's parity. Computing it keeps the identity
// correct on the next engine bump instead of silently dropping client hints.
const greaseSeparators = [" ", "(", ":", "-", ".", "/", ")", ";", "=", "?", "_"];
const greaseVersions = ["8", "99", "24"];

export function greaseBrand(major: number): { brand: string; version: string } {
  return {
    brand: `Not${greaseSeparators[major % 11]}A${greaseSeparators[(major + 1) % 11]}Brand`,
    version: greaseVersions[major % 3]!,
  };
}

function buildMetadata(
  major: number,
  fullVersion: string,
  platform: string,
  system: BrowserSystemIdentity | undefined,
): BrowserUserAgentMetadata {
  const grease = greaseBrand(major);
  const greaseBrandEntry = { brand: grease.brand, version: grease.version };
  const chromiumBrandEntry = { brand: "Chromium", version: String(major) };
  const greaseFullEntry = { brand: grease.brand, version: `${grease.version}.0.0.0` };
  const chromiumFullEntry = { brand: "Chromium", version: fullVersion };
  const greaseFirst = major % 2 === 0;
  return {
    brands: greaseFirst
      ? [greaseBrandEntry, chromiumBrandEntry]
      : [chromiumBrandEntry, greaseBrandEntry],
    fullVersionList: greaseFirst
      ? [greaseFullEntry, chromiumFullEntry]
      : [chromiumFullEntry, greaseFullEntry],
    fullVersion,
    platform,
    platformVersion: system?.platformVersion ?? "",
    architecture: system?.architecture ?? "",
    model: "",
    mobile: false,
    bitness: system?.bitness ?? "",
  };
}

/** The one identity every browser session presents, derived from the engine. */
export function browserIdentity(
  sessionUserAgent: string,
  system?: BrowserSystemIdentity,
): BrowserIdentity {
  const userAgent = chromeUserAgent(sessionUserAgent);
  const majorText = /Chrome\/(\d+)\./u.exec(userAgent)?.[1];
  if (!majorText) return { userAgent, clientHints: undefined, userAgentMetadata: undefined };
  const major = Number(majorText);
  const platform = userAgent.includes("Windows NT")
    ? "Windows"
    : userAgent.includes("Macintosh")
      ? "macOS"
      : "Linux";
  // The session user agent is already reduced by the time pages are created,
  // so the caller supplies the engine's real full version when it has one.
  const fullVersion =
    system?.fullVersion ??
    /Chrome\/(\d+\.\d+\.\d+\.\d+)/u.exec(sessionUserAgent)?.[1] ??
    `${major}.0.0.0`;
  const userAgentMetadata = buildMetadata(major, fullVersion, platform, system);
  return {
    userAgent,
    clientHints: {
      brands: formatBrandList(userAgentMetadata.brands),
      platform,
    },
    // A CDP user-agent override without metadata empties navigator.userAgentData,
    // so the JS identity must travel with the string, from the same source as
    // the wire hints above.
    userAgentMetadata,
  };
}

function formatSfString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function formatBrandList(
  entries: readonly { readonly brand: string; readonly version: string }[],
): string {
  return entries
    .map((entry) => `${formatSfString(entry.brand)};v=${formatSfString(entry.version)}`)
    .join(", ");
}

const lowEntropyHintNames = ["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"] as const;

/** Structured-Fields Client Hint wire values derived from the single JS identity. */
export function clientHintHeaderMap(
  metadata: BrowserUserAgentMetadata,
): ReadonlyMap<string, readonly [name: string, value: string]> {
  return new Map<string, readonly [string, string]>([
    ["sec-ch-ua", ["Sec-CH-UA", formatBrandList(metadata.brands)]],
    ["sec-ch-ua-mobile", ["Sec-CH-UA-Mobile", metadata.mobile ? "?1" : "?0"]],
    ["sec-ch-ua-platform", ["Sec-CH-UA-Platform", formatSfString(metadata.platform)]],
    ["sec-ch-ua-arch", ["Sec-CH-UA-Arch", formatSfString(metadata.architecture)]],
    ["sec-ch-ua-bitness", ["Sec-CH-UA-Bitness", formatSfString(metadata.bitness)]],
    ["sec-ch-ua-full-version", ["Sec-CH-UA-Full-Version", formatSfString(metadata.fullVersion)]],
    [
      "sec-ch-ua-full-version-list",
      ["Sec-CH-UA-Full-Version-List", formatBrandList(metadata.fullVersionList)],
    ],
    ["sec-ch-ua-model", ["Sec-CH-UA-Model", formatSfString(metadata.model)]],
    [
      "sec-ch-ua-platform-version",
      ["Sec-CH-UA-Platform-Version", formatSfString(metadata.platformVersion)],
    ],
    ["sec-ch-ua-wow64", ["Sec-CH-UA-WoW64", "?0"]],
    ["sec-ch-ua-form-factors", ["Sec-CH-UA-Form-Factors", formatSfString("Desktop")]],
  ]);
}

/**
 * Per-session `Accept-CH` preference store (RFC 8942). Electron has no
 * ClientHintsControllerDelegate, so without this store origins like Google
 * that request high-entropy Client Hints never receive them on follow-up
 * navigations or subresource requests.
 */
export class AcceptChStore {
  readonly #maxOrigins: number;
  readonly #origins = new Map<string, ReadonlySet<string>>();

  constructor(maxOrigins = 512) {
    this.#maxOrigins = maxOrigins;
  }

  observeResponseHeaders(
    origin: string,
    headers: Readonly<Record<string, readonly string[]>> | undefined,
  ): void {
    if (!headers) return;
    const clearSiteData = headerValues(headers, "clear-site-data");
    if (
      clearSiteData.some((value) =>
        /(?:^|,)\s*"(?:\*|cookies|cache|clientHints)"\s*(?:,|$)/iu.test(value),
      )
    ) {
      this.#origins.delete(origin);
    }
    const acceptCh = headerValues(headers, "accept-ch");
    if (acceptCh.length === 0) return;
    const tokens = new Set<string>();
    for (const line of acceptCh) {
      for (const raw of line.split(",")) {
        const token = raw.trim().toLowerCase();
        if (token.startsWith("sec-ch-ua")) tokens.add(token);
      }
    }
    this.#origins.delete(origin);
    if (tokens.size === 0) return;
    if (this.#origins.size >= this.#maxOrigins) {
      const oldest = this.#origins.keys().next().value;
      if (oldest !== undefined) this.#origins.delete(oldest);
    }
    this.#origins.set(origin, tokens);
  }

  requested(origin: string): ReadonlySet<string> | undefined {
    const hints = this.#origins.get(origin);
    if (!hints) return undefined;
    // Maintain LRU order.
    this.#origins.delete(origin);
    this.#origins.set(origin, hints);
    return hints;
  }

  applyRequestHeaders(
    origin: string,
    requestHeaders: Readonly<Record<string, string>>,
    hintMap: ReadonlyMap<string, readonly [name: string, value: string]>,
    includeHighEntropy = true,
  ): Record<string, string> | null {
    const requested = includeHighEntropy ? this.requested(origin) : undefined;
    // Fast path for normal subresource requests where Chromium already sent
    // Sec-CH-UA and no high-entropy hints apply: zero allocations.
    let hasSecChUa = false;
    for (const key in requestHeaders) {
      if (key.toLowerCase() === "sec-ch-ua") {
        hasSecChUa = true;
        break;
      }
    }
    if (hasSecChUa && !requested) return null;
    const present = new Set<string>();
    for (const key in requestHeaders) present.add(key.toLowerCase());
    const add: [string, string][] = [];
    // Low-entropy hints are always added on navigations (where Electron omits Sec-CH-UA).
    if (!hasSecChUa) {
      for (const key of lowEntropyHintNames) {
        if (present.has(key)) continue;
        const entry = hintMap.get(key);
        if (entry) add.push([entry[0], entry[1]]);
      }
    }
    if (requested) {
      for (const key of requested) {
        if (present.has(key)) continue;
        const entry = hintMap.get(key);
        if (entry) add.push([entry[0], entry[1]]);
      }
    }
    if (add.length === 0) return null;
    const updated: Record<string, string> = { ...requestHeaders };
    for (const [name, value] of add) updated[name] = value;
    return updated;
  }
}

function headerValues(
  headers: Readonly<Record<string, readonly string[]>>,
  lowercaseName: string,
): string[] {
  const values: string[] = [];
  for (const [key, list] of Object.entries(headers)) {
    if (key.toLowerCase() === lowercaseName) values.push(...list);
  }
  return values;
}

/** Metadata for a reduced UA built from an engine version, as Playwright needs. */
export function reducedUserAgentMetadata(
  version: string,
  platform: string,
  system?: BrowserSystemIdentity,
): BrowserUserAgentMetadata | undefined {
  const majorText = version.split(".")[0];
  const major = Number(majorText);
  if (!majorText || !Number.isInteger(major) || major <= 0) return undefined;
  return buildMetadata(major, version, platform, system);
}

export function chromeUserAgent(userAgent: string): string {
  return userAgent
    .replace(/\s[^\s/]+\/[^\s]+(?=\sChrome\/)/gu, "")
    .replace(/\sElectron\/[^\s]+/gu, "")
    .replace(/Chrome\/(\d+)\.\d+\.\d+\.\d+/u, "Chrome/$1.0.0.0");
}

/**
 * Extracts a sanitized `Opensteer/<version>` product token for origins (like
 * `https://accounts.google.com`) that reject Chromium-based browsers whose UA
 * impersonates exact official Google Chrome without `"Google Chrome"` Client
 * Hints or Chrome-only binary APIs. Never emits `Electron/...`.
 */
export function opensteerProductToken(brandedUserAgent: string, appVersion?: string): string {
  const fromUa = /\bOpensteer\/([0-9]+(?:\.[0-9]+)*)\b/u.exec(brandedUserAgent)?.[1];
  if (fromUa) return `Opensteer/${fromUa}`;
  const fromVersion = appVersion
    ? /^([0-9]+(?:\.[0-9]+)*)/u.exec(appVersion.trim())?.[1]
    : undefined;
  return `Opensteer/${fromVersion ?? "0.1.0"}`;
}
