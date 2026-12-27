import type { IdentityConfig } from "@opensteer/core";
import type { AccountSignInChoice } from "@opensteer/protocol/desktop";

export function accountPortalHref(input: {
  readonly desktop: boolean;
  readonly identityConfig: Pick<IdentityConfig, "portalOrigin"> | null;
}): string | null {
  if (input.desktop) return null;
  return input.identityConfig?.portalOrigin ?? null;
}

const connectHostname =
  /^connect-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9.-]+$/u;

/**
 * The Opensteer website signs a browser in to this Opensteer only at its Connect address
 * (`https://connect-<id>.<domain>`), where it hands over a grant. A page at this Opensteer's own
 * address (a Cloud Computer's, say) signs in there itself, so only a page the website opened goes
 * back through the website to sign in or out. Null for any other page.
 */
export function websiteSignInOrigin(
  identityConfig: Pick<IdentityConfig, "portalOrigin"> | null | undefined,
  page: Pick<Location, "hostname" | "protocol"> = window.location,
): string | null {
  const portalOrigin = identityConfig?.portalOrigin ?? null;
  return portalOrigin && page.protocol === "https:" && connectHostname.test(page.hostname)
    ? portalOrigin
    : null;
}

/** The Account's own page on the Opensteer website. */
export function accountPortalAccountUrl(portalOrigin: string): string {
  return new URL("/account", portalOrigin).toString();
}

/**
 * Signing in on the Opensteer website, straight to what the person chose. The website then opens
 * this Opensteer again, signed in, as it does from its Welcome.
 */
export function accountPortalSignInUrl(
  portalOrigin: string,
  provider: AccountSignInChoice,
): string {
  const url = new URL("/auth/sign-in", portalOrigin);
  url.searchParams.set("provider", provider);
  return url.toString();
}

/**
 * The same with nothing to choose: the website opens this Opensteer again for whoever is signed in
 * to it in this browser, and shows its Welcome when nobody is.
 */
export function accountPortalSilentSignInUrl(portalOrigin: string): string {
  const url = new URL("/auth/sign-in", portalOrigin);
  url.searchParams.set("silent", "1");
  return url.toString();
}

/**
 * Ends the website's session in this browser, and the browser's Account sign-in with it, then
 * lands on the website's Welcome. It is a top-level form POST, so it runs as the website's own
 * page does; nothing is sent with it. The phone and the computers stay signed in.
 */
export function leaveThroughAccountPortal(portalOrigin: string, page: Document = document): void {
  const form = page.createElement("form");
  form.method = "post";
  form.action = new URL("/auth/sign-out", portalOrigin).toString();
  form.hidden = true;
  page.body.append(form);
  form.submit();
}
