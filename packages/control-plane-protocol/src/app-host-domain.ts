import { parse as parseHost } from "tldts";
import { CloudComputerHostnameSchema } from "./cloud-computers.js";

const reservedNonPublicDomains = [
  "localhost",
  "local",
  "internal",
  "home.arpa",
  "arpa",
  "invalid",
  "test",
  "example",
  "onion",
  "alt",
  "example.com",
  "example.net",
  "example.org",
];

/** True when a lowercase DNS name is public (not localhost or a reserved non-public/example name). */
export function isPublicDnsDomain(domain: string): boolean {
  return !reservedNonPublicDomains.some((reserved) => sameOrSubdomain(domain, reserved));
}

function sameOrSubdomain(candidate: string, base: string): boolean {
  return candidate === base || candidate.endsWith(`.${base}`);
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/u, "");
}

function registrableSites(host: string): {
  readonly privateSite: string | null;
  readonly icannSite: string | null;
} {
  const withPrivate = parseHost(host, { allowPrivateDomains: true });
  const icannOnly = parseHost(host, { allowPrivateDomains: false });
  return {
    privateSite: withPrivate.domain,
    icannSite: icannOnly.domain,
  };
}

export interface ValidateAppsDomainInput {
  readonly appsDomain: string;
  readonly otherDomains: readonly string[];
  readonly trial: boolean;
  readonly envName: string;
  readonly trialEnvName: string;
}

export interface ValidateAppsDomainResult {
  /** True when the configured apps domain is not a private public suffix and runs under trial opt-in. */
  readonly isTrial: boolean;
}

/**
 * Validates an apps base domain (`<cc-label>.<appsDomain>`) by registrable domain (Public Suffix
 * List) and public-suffix status:
 * 1. Must be a valid lowercase public DNS domain of at most 186 characters.
 * 2. Must be a private public suffix (in the PSL private section) so each Home gets its own browser
 *    site and CA weekly certificate quota — unless `trial` is explicitly opted in, in which case a
 *    registrable domain is allowed for a small trial (ICANN public suffixes like `com` or `co.uk`
 *    are always refused).
 * 3. Its registrable site must differ from every domain in `otherDomains` (both with and without
 *    private PSL rules, and never equal/sub-name/parent), so tenant app scripts can never be
 *    same-site with Account, portal, website, Connect, or Homes.
 */
export function validateCloudComputerAppsDomain(
  input: ValidateAppsDomainInput,
): ValidateAppsDomainResult {
  const { appsDomain, otherDomains, trial, envName, trialEnvName } = input;
  if (!CloudComputerHostnameSchema.max(186).safeParse(appsDomain).success) {
    throw new Error(`Missing or invalid ${envName}`);
  }
  if (!isPublicDnsDomain(appsDomain)) {
    throw new Error(`${envName} (${appsDomain}) must be a public DNS domain`);
  }

  const parsedPrivate = parseHost(appsDomain, { allowPrivateDomains: true });
  const isPrivatePublicSuffix =
    parsedPrivate.isPrivate === true &&
    parsedPrivate.domain === null &&
    parsedPrivate.publicSuffix === appsDomain;

  if (!isPrivatePublicSuffix) {
    if (parsedPrivate.domain === null) {
      throw new Error(
        `${envName} (${appsDomain}) must be a private public suffix or a registrable domain, not an ICANN public suffix`,
      );
    }
    if (!parsedPrivate.isIcann && !parsedPrivate.isPrivate) {
      throw new Error(`${envName} (${appsDomain}) must be a public DNS domain`);
    }
    if (!trial) {
      throw new Error(
        `${envName} (${appsDomain}) is not a private public suffix in the Public Suffix List; ` +
          `each Home would share a browser site and weekly certificate quota with other Homes' apps. ` +
          `Use a PSL private public suffix, or set ${trialEnvName}=1 for a small trial only.`,
      );
    }
  }

  const appsSites = registrableSites(appsDomain);
  for (const rawOther of otherDomains) {
    const other = normalizeHost(rawOther);
    if (!other) continue;
    const otherSites = registrableSites(other);
    const overlapsName = sameOrSubdomain(appsDomain, other) || sameOrSubdomain(other, appsDomain);
    const sharesPrivateSite =
      appsSites.privateSite !== null && appsSites.privateSite === otherSites.privateSite;
    const sharesIcannSite =
      appsSites.icannSite !== null && appsSites.icannSite === otherSites.icannSite;
    if (overlapsName || sharesPrivateSite || sharesIcannSite) {
      throw new Error(`${envName} (${appsDomain}) must not share a registrable site with ${other}`);
    }
  }

  return { isTrial: !isPrivatePublicSuffix };
}

/** Plain startup warning logged once when a trial (non-public-suffix) apps domain is active. */
export function appsDomainTrialWarningMessage(appsDomain: string): string {
  return (
    `Cloud Computer app addresses are using trial apps domain ${appsDomain} (not a public suffix): ` +
    `apps of different Cloud Computers share a browser site with each other (never with Homes) ` +
    `and share one weekly certificate authority quota. Use a PSL private public suffix before broad rollout.`
  );
}
