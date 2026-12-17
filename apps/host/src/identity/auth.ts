import {
  AuthenticatedSessionSchema,
  OpensteerError,
  isLoopbackHostname,
  personalRemoteAuthorizationScheme,
  type AuthenticatedSession,
  type UserId,
} from "@opensteer/core";
import type { IntegrationAuthorizationSurface } from "@opensteer/integration-core/models";
import { type CookieSessionAuthentication, IdentityService } from "@opensteer/identity";

export interface RequestHeaders {
  readonly [name: string]: string | readonly string[] | number | undefined;
  readonly authorization?: string | readonly string[] | undefined;
  readonly cookie?: string | readonly string[] | undefined;
  readonly host?: string | readonly string[] | undefined;
  readonly origin?: string | readonly string[] | undefined;
}

export type HostSessionSurface = IntegrationAuthorizationSurface;

/** The authenticated credential family determines whether CSRF protection is needed. */
export type HostCredentialKind =
  "browser-cookie" | "native-oauth" | "personal-remote-cookie" | "personal-remote-header";

export interface AuthenticatedHostSession {
  readonly credentialKind: HostCredentialKind;
  readonly session: AuthenticatedSession;
  readonly surface: HostSessionSurface;
}

export interface PersonalRemoteSessionAuthenticator {
  authenticateCookieSession?(
    headers: RequestHeaders,
    options?: { readonly mutation?: boolean },
  ): Promise<CookieSessionAuthentication | null>;
  authenticateRemoteCredential(credential: string): Promise<AuthenticatedSession | null>;
  authenticateRemoteSession(
    headers: RequestHeaders,
    options?: { readonly mutation?: boolean },
  ): Promise<AuthenticatedSession | null>;
}

/**
 * The slice of Identity the authenticator itself calls. The whole service is
 * still what a Host hands it — `identity` re-exposes exactly what was passed,
 * which is why the routes reach the rest of it — but naming the authentication
 * surface lets a test stand one up against the real signatures.
 */
export type HostAuthenticatingIdentity = Pick<
  IdentityService,
  "authenticateNativeAccessToken" | "requireSession" | "userSessionProfile"
> &
  Partial<Pick<IdentityService, "authenticateCookieSession" | "isSessionCurrent">>;

export class HostAuthenticator<Identity extends HostAuthenticatingIdentity = IdentityService> {
  readonly #identity: Identity;
  readonly #personalRemote: PersonalRemoteSessionAuthenticator | undefined;
  readonly #publicOrigin: string;
  readonly #httpsPublicOrigin: boolean;
  /** The Home's own configured origin is on loopback: a Mac's Home. */
  readonly #loopbackHome: boolean;
  readonly #homeOrigins: (() => readonly string[]) | undefined;
  readonly #onAuthenticatedSession: ((session: AuthenticatedSession) => Promise<void>) | undefined;

  constructor(options: {
    readonly identity: Identity;
    readonly personalRemote?: PersonalRemoteSessionAuthenticator | undefined;
    readonly publicUrl: URL;
    /**
     * This Home's own origins now: its canonical origin and its current Remote access route
     * (`HomeAddressBook`). A cookie request whose Origin is none of them is no page of the Home's,
     * refused at once. Without it, another Origin than the canonical one is a page of the Home's
     * only when the identity finds it is the signed route's, with that route's session.
     */
    readonly homeOrigins?: () => readonly string[];
    readonly onAuthenticatedSession?: (session: AuthenticatedSession) => Promise<void>;
  }) {
    this.#identity = options.identity;
    this.#personalRemote = options.personalRemote;
    this.#publicOrigin = options.publicUrl.origin;
    this.#httpsPublicOrigin = options.publicUrl.protocol === "https:";
    this.#loopbackHome = isLoopbackHostname(options.publicUrl.hostname);
    this.#homeOrigins = options.homeOrigins;
    this.#onAuthenticatedSession = options.onAuthenticatedSession;
  }

  get identity(): Identity {
    return this.#identity;
  }

  get publicOrigin(): string {
    return this.#publicOrigin;
  }

  async authenticateUser(
    headers: RequestHeaders,
    options: { readonly mutation?: boolean } = {},
  ): Promise<UserId> {
    return (await this.authenticateSession(headers, options)).user.id;
  }

  async authenticateSession(
    headers: RequestHeaders,
    options: { readonly mutation?: boolean } = {},
  ): Promise<AuthenticatedSession> {
    return (await this.authenticateSessionContext(headers, options)).session;
  }

  async authenticateSessionContext(
    headers: RequestHeaders,
    options: { readonly mutation?: boolean } = {},
  ): Promise<AuthenticatedHostSession> {
    const authenticated = await this.#authenticateSessionContext(headers, options);
    await this.#onAuthenticatedSession?.(authenticated.session);
    return authenticated;
  }
  async #authenticateSessionContext(
    headers: RequestHeaders,
    options: { readonly mutation?: boolean },
  ): Promise<AuthenticatedHostSession> {
    // One parse, one decision: a request that presents an Authorization header
    // is answered from that credential's own family or refused. Falling
    // through to cookies would let an unusable or unknown authorization be
    // answered by whatever the user agent attached to the request.
    const authorization = parseAuthorization(headers.authorization);
    if (authorization?.scheme === "Bearer") {
      if (authorization.credential.startsWith("ost_mcp_")) throw invalidAuthorization();
      const claims = await this.#identity.authenticateNativeAccessToken(authorization.credential);
      const user = await this.#identity.userSessionProfile(claims.subject);
      return {
        credentialKind: "native-oauth",
        session: AuthenticatedSessionSchema.parse({
          absoluteExpiresAt: claims.absoluteExpiresAt.toISOString(),
          createdAt: claims.createdAt.toISOString(),
          expiresAt: claims.expiresAt.toISOString(),
          id: claims.sessionId,
          user,
        }),
        surface: "canonical",
      };
    }
    if (authorization) {
      const presented = await this.#personalRemote?.authenticateRemoteCredential(
        authorization.credential,
      );
      if (!presented) {
        throw new OpensteerError({
          code: "unauthorized",
          message: "Personal remote session credential is invalid",
        });
      }
      return {
        credentialKind: "personal-remote-header",
        session: presented,
        surface: "personal-remote",
      };
    }
    if (options.mutation) requireSingletonOrigin(headers.origin);
    // Everything above is a credential the caller states (a Bearer or a PersonalRemote header):
    // no page can attach one, so no page rule applies to it. From here the credential is a cookie,
    // which a browser attaches to whatever request a page makes (q1, G2): in every scope, a read
    // as much as a change and on every cookie socket, the request comes from the Home's own page.
    // - An Origin, when sent, is one of the Home's own (its canonical origin, its current route);
    //   no other page can send it, so Sec-Fetch-Site is not asked then (the desktop app's main
    //   process states the Home's origin, whatever Sec-Fetch-Site its engine adds). Each cookie is
    //   then the session of its own origin only: the route's cookie of the route, the canonical
    //   cookie of the canonical origin.
    // - With no Origin, Sec-Fetch-Site, when sent, is `same-origin` or `none` (an address typed or
    //   a bookmark). An app is same-site with its Home (another loopback port on a Mac, a name
    //   under a networked Home's app host suffix, and on a Cloud Computer every other Home's apps
    //   too), and the session cookie is `SameSite=Lax`, so it reaches the Home from such a page:
    //   `same-site` is refused. A request that says neither where it comes from is refused too,
    //   unless the Home is a Mac's on loopback and the request is addressed to a bare loopback
    //   host: every browser sends Fetch Metadata over HTTPS (the Home's public name, its Remote
    //   access route) and the desktop app's main process sends the Home's Origin; an older Safari
    //   still reaches a Mac Home at its loopback address, where it is never given an app address.
    //   The Host header alone never makes a request loopback: an HTTPS Home behind a proxy that
    //   does not forward Host sees its own loopback listener's name there.
    // What this does NOT do: a program outside a browser that holds the cookie's value sets
    // whatever headers it likes; keeping the value out of other hands is the browsers' part (the
    // Home's own browsers never load the Home, so it never exists there, G1).
    const originSent = headers.origin !== undefined;
    if (!originSent)
      requireOwnPageRequest(
        headers,
        !(this.#loopbackHome && isBareLoopbackHost(firstHeader(headers.host))),
      );
    else if (
      this.#homeOrigins &&
      !this.#homeOrigins().includes(requestOrigin(headers.origin) ?? "")
    )
      throw new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
    // Over HTTPS, canonical and Personal remote sessions share the same `__Host-opensteer.session`
    // cookie name, so one lookup classifies and validates the session without checking it twice.
    if (this.#httpsPublicOrigin && this.#personalRemote?.authenticateCookieSession) {
      const resolved = await this.#personalRemote.authenticateCookieSession(headers, {
        mutation: (options.mutation ?? false) || originSent,
      });
      if (resolved?.kind === "personal-remote-cookie") {
        return {
          credentialKind: "personal-remote-cookie",
          session: resolved.session,
          surface: "personal-remote",
        };
      }
      if (options.mutation && requestOrigin(headers.origin) !== this.#publicOrigin) {
        throw new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
      }
      if (originSent && requestOrigin(headers.origin) !== this.#publicOrigin)
        throw this.#homeOrigins
          ? new OpensteerError({ code: "unauthorized", message: "Authentication required" })
          : new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
      if (resolved?.kind === "browser-cookie") {
        return {
          credentialKind: "browser-cookie",
          session: resolved.session,
          surface: "canonical",
        };
      }
      throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
    }
    const remote = await this.#personalRemote?.authenticateRemoteSession(headers, {
      mutation: (options.mutation ?? false) || originSent,
    });
    if (remote) {
      return {
        credentialKind: "personal-remote-cookie",
        session: remote,
        surface: "personal-remote",
      };
    }
    if (options.mutation && requestOrigin(headers.origin) !== this.#publicOrigin) {
      throw new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
    }
    // Another Origin than the canonical one: a read from the Home's own route (one `homeOrigins`
    // names) carried no session of the route's, so it is not signed in there, whatever cookie of
    // another origin it carries; any other Origin is no page of the Home's.
    if (originSent && requestOrigin(headers.origin) !== this.#publicOrigin)
      throw this.#homeOrigins
        ? new OpensteerError({ code: "unauthorized", message: "Authentication required" })
        : new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
    if (
      this.#httpsPublicOrigin &&
      !this.#personalRemote &&
      this.#identity.authenticateCookieSession
    ) {
      const resolved = await this.#identity.authenticateCookieSession(toWebHeaders(headers), {
        allowRemote: false,
      });
      if (resolved?.kind !== "browser-cookie") {
        throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
      }
      return {
        credentialKind: "browser-cookie",
        session: resolved.session,
        surface: "canonical",
      };
    }
    return {
      credentialKind: "browser-cookie",
      session: await this.#identity.requireSession(toWebHeaders(headers)),
      surface: "canonical",
    };
  }

  /**
   * Re-verifies an already-authenticated request before its response leaves the Host, so a
   * session revoked, expired, or cut off from its route during a slow handler receives no data.
   *
   * Native OAuth tokens keep their own single-query `authenticateNativeAccessToken` verification
   * because `isSessionCurrent` does not inspect the JWT `exp`, `host_oauth_clients.disabled`, or
   * the client registration's `credentialsNotBefore` line.
   */
  async revalidateSession(
    headers: RequestHeaders,
    authenticated: AuthenticatedHostSession,
  ): Promise<void> {
    if (authenticated.credentialKind === "native-oauth") {
      const authorization = parseAuthorization(headers.authorization);
      if (authorization?.scheme !== "Bearer" || authorization.credential.startsWith("ost_mcp_")) {
        throw invalidAuthorization();
      }
      const claims = await this.#identity.authenticateNativeAccessToken(authorization.credential);
      if (
        claims.sessionId !== authenticated.session.id ||
        claims.subject !== authenticated.session.user.id
      ) {
        throw new OpensteerError({ code: "unauthorized", message: "This session ended." });
      }
      return;
    }
    if (this.#identity.isSessionCurrent) {
      const expected =
        authenticated.credentialKind === "browser-cookie"
          ? { remote: false }
          : authenticated.credentialKind === "personal-remote-cookie"
            ? { remote: true, delivery: "cookie" as const }
            : { remote: true, delivery: "header" as const };
      const current = await this.#identity.isSessionCurrent(
        authenticated.session.id,
        authenticated.session.user.id,
        expected,
      );
      if (current) return;
      if (authenticated.credentialKind === "personal-remote-header") {
        throw new OpensteerError({
          code: "unauthorized",
          message: "Personal remote session credential is invalid",
        });
      }
      throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
    }
    const current = await this.authenticateSession(headers);
    if (
      current.id !== authenticated.session.id ||
      current.user.id !== authenticated.session.user.id
    ) {
      throw new OpensteerError({ code: "unauthorized", message: "This session ended." });
    }
  }

  requireExactOrigin(headers: RequestHeaders): void {
    if (requestOrigin(headers.origin) !== this.#publicOrigin) {
      throw new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
    }
  }

  requireCanonicalSurface(headers: RequestHeaders): void {
    if (
      firstHeader(headers.host)?.toLowerCase() !== new URL(this.#publicOrigin).host.toLowerCase()
    ) {
      throw canonicalAuthorizationRequired();
    }
  }
}

// Shown for a sign-in whose provider returns to this computer's loopback address.
export const canonicalAuthorizationRepair =
  "This sign-in returns to the computer running Opensteer, so finish it there.";

export function canonicalAuthorizationRequired(): OpensteerError {
  return new OpensteerError({
    code: "canonical_surface_required",
    message: canonicalAuthorizationRepair,
  });
}

/**
 * The two authorization schemes this Host answers, parsed once. A repeated
 * header, an unknown scheme, a missing credential and an oversized one are all
 * failures rather than an absent authorization: an authorization the Host
 * cannot read is never the same thing as no authorization at all.
 */
function parseAuthorization(
  value: string | readonly string[] | undefined,
): { readonly credential: string; readonly scheme: "Bearer" | "PersonalRemote" } | undefined {
  if (value === undefined) return undefined;
  const header = typeof value === "string" ? value : value.length === 1 ? value[0] : undefined;
  if (header === undefined) throw invalidAuthorization();
  const separator = header.indexOf(" ");
  const scheme = separator < 0 ? header : header.slice(0, separator);
  if (scheme !== "Bearer" && scheme !== personalRemoteAuthorizationScheme) {
    throw invalidAuthorization();
  }
  const credential = separator < 0 ? "" : header.slice(separator + 1);
  if (!credential || credential.includes(" ") || credential.length > 16_384) {
    throw invalidAuthorization();
  }
  return { credential, scheme };
}

function invalidAuthorization(): OpensteerError {
  return new OpensteerError({ code: "unauthorized", message: "Authorization header is invalid" });
}

export function toWebHeaders(input: RequestHeaders): Headers {
  const headers = new Headers();
  for (const [name, raw] of Object.entries(input)) {
    if (raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (const value of raw) headers.append(name, value);
    } else {
      headers.set(name, String(raw));
    }
  }
  return headers;
}

function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}

function requestOrigin(value: RequestHeaders["origin"]): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A Host header that is a loopback host with an optional port, read as a host and nothing more. */
function isBareLoopbackHost(value: string | undefined): boolean {
  const host = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/iu.exec(value ?? "")?.[1];
  return host !== undefined && isLoopbackHostname(host);
}

/** A cookie's request comes from the Home's own page or the person's own address bar (q1). */
function requireOwnPageRequest(headers: RequestHeaders, metadataRequired: boolean): void {
  const site = headers["sec-fetch-site"];
  if (site === undefined && !metadataRequired) return;
  if (site !== "same-origin" && site !== "none")
    throw new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
}

function requireSingletonOrigin(value: RequestHeaders["origin"]): void {
  if (typeof value !== "string" || value === "null") {
    throw new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
  }
}
