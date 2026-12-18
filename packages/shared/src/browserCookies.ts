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
function checkCookie(field: string, https: boolean, isolatedApp = false): void {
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
    isolatedApp && field.startsWith(pair + "; Path=/; Secure; SameSite=None; Partitioned");
  if (
    equals < 1 ||
    (app ? /\s/u.test(name) : !token.test(name)) ||
    /[\r\n\0]/u.test(field) ||
    (!app && /,\s*[^;,\s=]+=/u.test(field)) ||
    ((https || secure || name.startsWith("__Host-")) &&
      (!secure || path !== "/" || !name.startsWith("__Host-")))
  )
    throw new Error("Invalid host cookie");
}

/** Raw responses (including app upgrades) always use Secure host cookies. */
export function cookieHeaders<T extends CookieFields>(
  fields: T,
  source?: "isolated-app",
): { "set-cookie": T } {
  for (const value of [fields].flat())
    checkCookie(value, true, source === "isolated-app" && Array.isArray(fields));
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
  for (const value of values) checkCookie(value, false);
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

/** Declared where a route is registered. Only a document or one of the
 * bound browser protocols can use cookies on an arrival from another site. */
export type BrowserRoute =
  | "action"
  | "api"
  | "protocol"
  | "shell"
  | "authorization"
  | "identity-return"
  | "integration-return"
  | "mcp-return";

// Each registration gets its own Fastify options. Routes with other options
// put the same declaration directly in their config.
export const apiRead = () => ({ config: { browser: "api" as const } });
export const browserAction = () => ({ config: { browser: "action" as const } });
export const protocolRoute = () => ({ config: { browser: "protocol" as const } });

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
      (site === undefined || site === "none"))
  );
}

function cookiePairs(header: string) {
  const pairs = new Map<string, string>();
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    if (!token.test(name)) continue;
    // Ignore ambiguous names without losing unrelated host cookies.
    pairs.set(name, pairs.has(name) ? "" : part.slice(index + 1).trim());
  }
  return pairs;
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
    if (!route.config?.browser)
      throw new Error("Declare the browser policy on " + route.method + " " + route.url);
  });
  app.addHook("onRequest", async (request, reply) => {
    const surface = select(request);
    if (surface === "isolated-app") {
      isolated.add(request);
      return;
    }
    if (surface.origin.protocol === "https:") secureRequests.add(request);

    const header = request.headers.cookie;
    delete request.headers.cookie;
    const route = request.routeOptions.config?.browser;
    const own = ownBrowserRequest(request, surface, route);
    const read = request.method === "GET" && request.headers.origin === undefined;
    const navigation =
      read &&
      request.headers["sec-fetch-mode"] === "navigate" &&
      request.headers["sec-fetch-dest"] === "document";
    const site = request.headers["sec-fetch-site"];
    // Older document clients omit Fetch Metadata, and a top-level GET usually
    // has no Origin either. The route opts in to public document arrivals.
    // Accept selects HTML here. It never establishes same-origin authority.
    const legacyDocument =
      read &&
      site === undefined &&
      request.headers["sec-fetch-mode"] === undefined &&
      request.headers["sec-fetch-dest"] === undefined &&
      request.headers.accept?.split(",").some((type) => type.trim().toLowerCase() === "text/html");
    const document = navigation || !!legacyDocument;
    if (route === "shell" && surface.shell) {
      surface.shell(reply, document);
      if (reply.sent) return reply;
    }
    if (!header) return;
    const arrival = document && (route === "authorization" || route === "shell");
    const cookies = cookiePairs(header);
    // A callback proves its own flow, even when the last hop is same-origin.
    const callback = route?.endsWith("-return");
    const returning =
      own ||
      (read &&
        (navigation ||
          (request.headers["sec-fetch-mode"] === undefined &&
            request.headers["sec-fetch-dest"] === undefined)));
    const allowed = (name: string) =>
      callback ? returning && surface.flow?.(name) === true : own || arrival;
    const https = surface.origin.protocol === "https:";
    for (const name of cookies.keys()) {
      if ((https && !name.startsWith("__Host-")) || !allowed(name)) cookies.delete(name);
    }
    const kept = Array.from(cookies, ([name, value]) => value && name + "=" + value).filter(
      Boolean,
    );
    if (kept.length) request.headers.cookie = kept.join("; ");
  });
  // The gateway takes ownership in onRequest. An app authority must never fall through
  // to an ordinary Home handler if registration or routing changes.
  app.addHook("preValidation", async (request, reply) => {
    if (isolated.has(request)) return reply.code(404).send();
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const raw = reply.getHeader("set-cookie");
    if (raw === undefined) return payload;
    const fields = [raw].flat().map(String);
    // Remove first. An invalid field cannot survive on the error response.
    void reply.removeHeader("set-cookie");
    const https = isolated.has(request) || secureBrowserRequest(request);
    for (const field of fields) checkCookie(field, https);
    if (fields.length) void reply.header("set-cookie", fields);
    return payload;
  });
  return app;
}
