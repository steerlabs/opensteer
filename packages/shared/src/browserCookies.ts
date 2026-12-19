import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

type CookieFields = string | readonly string[];
type CookieTarget =
  | Headers
  | { header(name: string, value: string | string[]): unknown }
  | { setHeader(name: string, value: string | string[]): unknown };

const token = /^[!#$%&'*+.^_`|~0-9a-z-]+$/iu;

// Only this empty, root-scoped tombstone can retire the pre-upgrade preference.
export const retireSafeModeCookie =
  "opensteer-ui-safe-mode=; Path=/; Secure; SameSite=Lax; Max-Age=0";

/** Validate a whole field before forwarding it, including fields from an auth library or proxy.
 * Never include the field (or even a cookie name) in an exception. */
function checkCookie(
  field: string,
  https: boolean,
  source?: CookieTransition | "isolated-app",
  writing = false,
): void {
  if (field === retireSafeModeCookie) return;
  const [pair = "", ...attributes] = field.split(";");
  const equals = pair.indexOf("=");
  const name = pair.slice(0, equals);
  let secure = false;
  let path;
  for (const attribute of attributes) {
    const [key, ...rest] = attribute.split("=");
    switch (key!.trim().toLowerCase()) {
      case "domain":
        throw new Error("Domain cookies are forbidden");
      case "secure":
        if (rest.length) throw new Error("Invalid Secure attribute");
        secure = true;
        break;
      case "path":
        if (path !== undefined) throw new Error("Ambiguous cookie path");
        path = rest.join("=").trim();
        break;
    }
  }
  // The gateway rewrites one parsed Set-Cookie field at a time. Keep names
  // browsers accept (including PHP arrays) and commas inside the app's value.
  // A joined field from an ordinary writer must still fail closed.
  const app =
    source === "isolated-app" &&
    field.startsWith(pair + "; Path=/; Secure; SameSite=None; Partitioned");
  const removal = field.startsWith(name + "=;") && /;\s*Max-Age=0(?:;|$)/iu.test(field);
  const legacy =
    name.startsWith("__Secure-") &&
    path !== undefined &&
    source !== "isolated-app" &&
    source?.legacyPath(name, writing || removal) === path;
  if (
    equals < 1 ||
    (app ? /\s/u.test(name) : !token.test(name)) ||
    /[\r\n\0]/u.test(field) ||
    (!app && /,\s*[^;,\s=]+=/u.test(field)) ||
    ((https || secure || name.startsWith("__Host-")) &&
      (!secure || (!legacy && (path !== "/" || !name.startsWith("__Host-")))))
  )
    throw new Error("Invalid host cookie");
}

/** Raw responses (including app upgrades) always use Secure host cookies. */
export function cookieHeaders<T extends CookieFields>(
  fields: T,
  source?: "isolated-app",
): { "set-cookie": T } {
  for (const value of [fields].flat())
    checkCookie(value, true, Array.isArray(fields) ? source : undefined);
  return { "set-cookie": fields };
}

/** The same writer for internal web responses, RPC replies and ordinary Fastify replies.
 * At the HTTP boundary we additionally require Secure based on configured deployment,
 * independent of the attributes a caller supplied. */
export function writeCookies(target: CookieTarget, fields: CookieFields): void {
  // The OAuth provider hard-codes a callback-specific path for its logout proof.
  // Give just this library cookie the root path required by its literal __Host- name.
  const values = (typeof fields === "string" ? [fields] : fields).map((value) =>
    /^__Host-opensteer\.(?:account|session)\.oauth_logout_confirmation=/u.test(value)
      ? value.replace(
          /; Path=\/(?:api\/auth|v1\/auth\/native)\/oauth2\/end-session\/confirm(?=;|$)/u,
          "; Path=/",
        )
      : value,
  );
  if (!values.length) return;
  for (const value of values) checkCookie(value, false, transitions.get(target), true);
  if ("append" in target) {
    for (const value of values) target.append("set-cookie", value);
  } else if ("header" in target) {
    void target.header("set-cookie", typeof fields === "string" ? values[0]! : values);
  } else {
    target.setHeader("set-cookie", typeof fields === "string" ? values[0]! : values);
  }
}

// Pin the transport to the configured route selected at ingress. The active Home route
// can change during a request. A loopback Home can also answer a public HTTPS address.
const secureRequests = new WeakSet<FastifyRequest>();
export function secureBrowserRequest(request: FastifyRequest): boolean {
  return secureRequests.has(request);
}

/** Only a named Account cookie may use its old Secure path during rollout.
 * The origin gate runs first. The writer checks the final fields again after translation. */
export interface CookieTransition {
  current(name: string): string | undefined;
  legacyPath(name: string, internalOrRemoval: boolean): string | undefined;
  read(request: FastifyRequest, cookies: ReadonlyMap<string, string>): Promise<string[]>;
  write(request: FastifyRequest, raw: string[]): { fields: string[]; noStore: boolean };
}
const transitions = new WeakMap<object, CookieTransition>();

/** Declared where a route is registered. Only a document or one of the
 * bound browser protocols can use cookies on an arrival from another site. */
const browserRoutes = [
  "page",
  "action",
  "api",
  "protocol",
  "handoff",
  "shell",
  "authorization",
  "portal-return",
  "provider-return",
  "broker-return",
  "identity-return",
  "integration-return",
  "mcp-return",
] as const;
export type BrowserRoute = (typeof browserRoutes)[number];
const knownRoutes: ReadonlySet<unknown> = new Set(browserRoutes);

// Each registration gets its own Fastify options. Routes with other options
// put the same declaration directly in their config.
export const apiRead = () => ({ config: { browser: "api" as const } });
export const browserAction = () => ({ config: { browser: "action" as const } });
export const protocolRoute = () => ({ config: { browser: "protocol" as const } });
export const renderPage = () => ({ config: { browser: "page" as const } });
export const authorizeEntry = () => ({ config: { browser: "authorization" as const } });

declare module "fastify" {
  interface FastifyContextConfig {
    readonly browser?: BrowserRoute;
  }
}

export interface BrowserSurface {
  readonly origin: URL;
  readonly loopback?: boolean;
  /** A Home accepts a typed or bookmarked read as well as same-origin reads. */
  readonly directReads?: boolean;
  /** A callback can carry its own state binding, never the person's session. */
  readonly flow?: (name: string) => boolean;
  /** A shell can resolve its display preference before choosing the interface. */
  readonly shell?: (reply: FastifyReply, document: boolean) => void;
  /** The Portal can replace its old binding only after proving the new identity. */
  readonly replacement?: { name: string; keep(value: string): void };
  readonly transition?: CookieTransition;
}

// Browsers that send Fetch Metadata here include Site. Without Site, Mode and
// Dest tell us nothing about who initiated the request. Non-browser clients
// control their own headers and cookie jars, and may supply just one field.
function hasFetchMetadata(headers: FastifyRequest["headers"]): boolean {
  return headers["sec-fetch-site"] !== undefined;
}

export function ownBrowserRequest(
  request: Pick<FastifyRequest, "method" | "headers">,
  surface: BrowserSurface,
  route?: BrowserRoute,
): boolean {
  const { headers, method } = request;
  if (headers.origin !== undefined) return headers.origin === surface.origin.origin;
  if (route === "action") return false;
  if (
    method !== "GET" &&
    method !== "HEAD" &&
    !(method === "POST" && surface.directReads && route === "api")
  )
    return false;
  const site = headers["sec-fetch-site"];
  return (
    site === "same-origin" ||
    (surface.directReads === true && site === "none") ||
    (surface.loopback === true &&
      surface.origin.protocol === "http:" &&
      (!hasFetchMetadata(headers) || site === "none"))
  );
}

function cookiePairs(header: string, transition?: CookieTransition) {
  const pairs = new Map<string, string>();
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) {
      const bare = part.trim();
      if (transition?.current(bare)) pairs.set(bare, "");
      continue;
    }
    const name = part.slice(0, index).trim();
    if (!token.test(name)) continue;
    // Keep an ambiguous name present but unusable. It cannot trigger legacy fallback,
    // and a duplicate unrelated name never suppresses a valid host cookie.
    pairs.set(name, pairs.has(name) ? "" : part.slice(index + 1).trim());
  }
  return pairs;
}

// A startup refusal names its route so an operator can fix it, and nothing else. Only an error
// raised here is recognized: a loaded module cannot make one up, only pass one on.
const refusals = new WeakMap<object, string>();
const shown = (value: unknown) =>
  String(value)
    .replace(/[^\x21-\x7e]/gu, "?")
    .slice(0, 160);

function refuseRoute(text: string): never {
  const error = new Error(text);
  refusals.set(error, text);
  throw error;
}

/** The route a registration refusal names, if this module raised it (directly or as a cause). */
export function browserRouteRefusal(error: unknown): string | undefined {
  try {
    for (let depth = 0; depth < 8 && typeof error === "object" && error !== null; depth++) {
      const text = refusals.get(error);
      if (text) return text;
      error = (error as { cause?: unknown }).cause;
    }
  } catch {
    // A cause getter belongs to whoever threw. Its failure names nothing.
  }
  return undefined;
}

/** Wrap the root instance before any plugin or route can register. Public endpoints and
 * explicit bearer credentials remain usable, but a foreign request has no ambient authority.
 * Isolated app requests are hijacked by the app gateway before any Home handler runs. */
export function withBrowserCookies(
  app: FastifyInstance,
  select: (request: FastifyRequest) => BrowserSurface | "isolated-app",
): FastifyInstance {
  const isolated = new WeakSet<FastifyRequest>();
  app.addHook("onRoute", (route) => {
    const where = shown([route.method].flat().join(",")) + " " + shown(route.url);
    const kind: unknown = route.config?.browser;
    if (!kind) refuseRoute("Declare the browser policy on " + where);
    // A misspelt kind would otherwise get some other route's treatment without a word.
    if (!knownRoutes.has(kind))
      refuseRoute('Unknown browser policy "' + shown(kind) + '" on ' + where);
  });
  app.addHook("onRequest", async (request, reply) => {
    const surface = select(request);
    if (surface === "isolated-app") {
      isolated.add(request);
      return;
    }
    if (surface.origin.protocol === "https:") secureRequests.add(request);
    if (surface.transition) transitions.set(reply, surface.transition);
    const header = request.headers.cookie;
    delete request.headers.cookie;
    // Node keeps every field as received in rawHeaders. Withheld means withheld there too. Only
    // Cookie pairs go, so a reader counting other fields (the Home's duplicate check) is unchanged.
    const raw = request.raw.rawHeaders;
    for (let index = raw.length - 2; index >= 0; index -= 2)
      if (raw[index]!.toLowerCase() === "cookie") raw.splice(index, 2);
    const route = request.routeOptions.config?.browser;
    const own = ownBrowserRequest(request, surface, route);
    const read = request.method === "GET" && request.headers.origin === undefined;
    const metadata = hasFetchMetadata(request.headers);
    // Accept selects an HTML document for legacy clients. It never establishes
    // same-origin authority for an API read or action.
    const document =
      read &&
      (metadata
        ? request.headers["sec-fetch-mode"] === "navigate" &&
          request.headers["sec-fetch-dest"] === "document"
        : !!request.headers.accept
            ?.split(",")
            .some((type) => type.trim().toLowerCase() === "text/html"));
    if (route === "shell" && surface.shell) {
      surface.shell(reply, document);
      if (reply.sent) return reply;
    }
    if (!header) return;
    const arrival =
      document &&
      (route === "page" || route === "handoff" || route === "authorization" || route === "shell");
    const cookies = cookiePairs(header, surface.transition);
    // A callback proves its own flow, even when the last hop is same-origin.
    // An Apple form repost is same-origin POST. A provider GET may be a legacy
    // navigation without Fetch Metadata. A cross-origin fetch or frame is neither.
    const callback = route?.endsWith("-return");
    const returning = own || document || (read && !metadata);
    if (surface.replacement && returning) {
      const value = cookies.get(surface.replacement.name);
      if (value) surface.replacement.keep(value);
    }
    const allowed = (name: string) =>
      callback ? returning && surface.flow?.(name) === true : own || arrival;
    const https = surface.origin.protocol === "https:";
    const transition = transitions.get(reply);
    for (const name of cookies.keys()) {
      const current = transition?.current(name) ?? name;
      if ((https && !current.startsWith("__Host-")) || !allowed(current)) cookies.delete(name);
    }
    const kept = transition
      ? await transition.read(request, cookies)
      : Array.from(cookies, ([name, value]) => value && name + "=" + value).filter(Boolean);
    if (kept.length) {
      request.headers.cookie = kept.join("; ");
      raw.push("Cookie", request.headers.cookie);
    }
  });
  // The gateway takes ownership in onRequest. An app authority must never fall through
  // to an ordinary Home handler if registration or routing changes.
  app.addHook("preValidation", async (request, reply) => {
    if (isolated.has(request)) return reply.code(404).send();
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const route = request.routeOptions.config?.browser;
    // A Home shell serves versioned files. The static distribution
    // owns their revalidation and denies framing.
    if (!isolated.has(request) && (route === "page" || route === "handoff")) {
      void reply.header("cache-control", "no-store").header("x-frame-options", "DENY");
    }
    const raw = reply.getHeader("set-cookie");
    const transition = transitions.get(reply);
    transitions.delete(reply);
    if (raw === undefined && !transition) return payload;
    const incoming = raw === undefined ? [] : [raw].flat().map(String);
    // Remove first. An invalid field cannot survive on the error response.
    void reply.removeHeader("set-cookie");
    const https = isolated.has(request) || secureBrowserRequest(request);
    if (transition) for (const field of incoming) checkCookie(field, https, transition, true);
    const result = transition?.write(request, incoming);
    const fields = result?.fields ?? incoming;
    if (result?.noStore) void reply.header("cache-control", "private, no-store");
    for (const field of fields) checkCookie(field, https, transition);
    if (fields.length) void reply.header("set-cookie", fields);
    return payload;
  });
  return app;
}
