import type { FastifyReply, FastifyRequest } from "fastify";
import { ControlPlaneError } from "../server/errors.js";

export const denyFraming = "frame-ancestors 'none'";

/**
 * An answer that is no page, opened as one: Opensteer's own pages stay with the person, so it is
 * a page of no site at all, and nothing in it acts as this one. A program that asks for the
 * answer notices nothing.
 */
const noPagePolicy = `sandbox; default-src 'none'; ${denyFraming}`;

/**
 * The referrer policy of a page whose form posts to another site that checks where it came
 * from: an Opensteer's own address checks the handoff came from this site. A form post sends
 * `Origin: null` across sites under `same-origin` or `no-referrer`, so such a page sends only
 * its origin, and never its path, instead.
 */
export const crossSiteFormReferrerPolicy = "strict-origin-when-cross-origin";

/** Shared by Account and Portal responses, including redirects and errors. */
export function secureBrowserResponse(reply: FastifyReply): void {
  // Same-origin form submissions need their Origin header for CSRF validation. A route that
  // chose its own policy keeps it.
  if (!reply.hasHeader("referrer-policy")) void reply.header("referrer-policy", "same-origin");
  void reply
    .header("strict-transport-security", "max-age=31536000; includeSubDomains")
    .header(
      "permissions-policy",
      // `unload`: see `asksAgain` in pages.ts.
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), unload=(self)",
    )
    .header("x-content-type-options", "nosniff")
    .header("x-frame-options", "DENY");
  const type = reply.getHeader("content-type");
  const page = typeof type === "string" && type.startsWith("text/html");
  // A redirect is never shown, and signing in goes over them.
  if (!page && (reply.statusCode < 300 || reply.statusCode >= 400)) {
    void reply.header("content-security-policy", noPagePolicy);
    return;
  }
  const policy = reply.getHeader("content-security-policy");
  if (
    typeof policy !== "string" ||
    !policy.split(";").some((value) => value.trim() === denyFraming)
  )
    void reply.header(
      "content-security-policy",
      policy ? `${policy}, ${denyFraming}` : denyFraming,
    );
}

/**
 * Shared browser-facing primitives for the two vhosts this process serves: the
 * Account authorization host and the apex portal. Everything here is about the
 * mechanics of an HTML request — cookies, form bodies and exact-origin proof —
 * never about what either vhost decides.
 */

export function parseForm(body: unknown): Record<string, string> {
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : typeof body === "string" ? body : "";
  return Object.fromEntries(new URLSearchParams(text));
}

/**
 * Browser mutations carry an exact `Origin`. The vhost that serves the form is
 * the only origin allowed to submit it, so a portal form can never be posted
 * from the Account host and the reverse holds too.
 */
export function requireExactOrigin(request: FastifyRequest, origin: string): void {
  if (request.headers.origin !== origin) {
    throw new ControlPlaneError("forbidden", "Request origin is not allowed");
  }
}

export function readCookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const entry of header.split(";")) {
    const separator = entry.indexOf("=");
    if (separator === -1) continue;
    if (entry.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(entry.slice(separator + 1).trim());
  }
  return undefined;
}

export interface CookieAttributes {
  readonly domain?: string;
  readonly httpOnly?: boolean;
  readonly maxAgeSeconds?: number;
  readonly path?: string;
  readonly sameSite?: "Lax" | "Strict";
  readonly secure?: boolean;
}

export function serializeCookie(
  name: string,
  value: string,
  attributes: CookieAttributes = {},
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${attributes.path ?? "/"}`];
  if (attributes.domain) parts.push(`Domain=${attributes.domain}`);
  if (attributes.maxAgeSeconds !== undefined) parts.push(`Max-Age=${attributes.maxAgeSeconds}`);
  parts.push(`SameSite=${attributes.sameSite ?? "Lax"}`);
  if (attributes.secure ?? true) parts.push("Secure");
  if (attributes.httpOnly ?? true) parts.push("HttpOnly");
  return parts.join("; ");
}

export function expiredCookie(name: string, attributes: CookieAttributes = {}): string {
  return serializeCookie(name, "", { ...attributes, maxAgeSeconds: 0 });
}

/** Adds one `Set-Cookie` without discarding cookies another writer already set. */
export function appendSetCookie(reply: FastifyReply, cookie: string): void {
  void reply.header("set-cookie", [...currentSetCookies(reply), cookie]);
}

export function currentSetCookies(reply: FastifyReply): readonly string[] {
  const existing = reply.getHeader("set-cookie");
  if (existing === undefined) return [];
  return Array.isArray(existing) ? existing.map(String) : [String(existing)];
}
