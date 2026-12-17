import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ControlPlaneAuth } from "../auth/auth.js";

export type AccountCookieStage = "prepare" | "move" | "only-new";

// Keep Better Auth's signed value and its internal cookie names unchanged. Only
// the HTTP boundary translates names. No token or grant is minted here.
interface Names {
  legacy: string;
  current: string;
  path: string;
}
const names = new Map<string, Names>();
function pair(legacy: string, current: string, path = "/") {
  const item = { legacy, current, path };
  names.set(legacy, item);
  names.set(current, item);
  return item;
}
const session = pair("__Secure-__Host-opensteer.account", "__Host-opensteer.account");
const logout = ".oauth_logout_confirmation";
pair(session.legacy + logout, session.current + logout, "/api/auth/oauth2/end-session/confirm");
for (const suffix of ["state", "oauth_state", "dont_remember", "session_data", "account_data"])
  pair("__Secure-better-auth." + suffix, "__Host-opensteer." + suffix);

function identify(name: string): Names | undefined {
  const known = names.get(name);
  if (known) return known;
  // The broker binds each in-flight launch to its own cookie. Never retain
  // user-supplied names in the process-wide table.
  const attempt = /^__(?:Secure|Host)-opensteer\.oauth\.(hoa_[0-9a-f-]{36})$/u.exec(name)?.[1];
  if (!attempt) return undefined;
  return {
    legacy: "__Secure-opensteer.oauth." + attempt,
    current: "__Host-opensteer.oauth." + attempt,
    path: "/v1/oauth-broker",
  };
}

const remove = (name: string, path: string) =>
  name + "=; Path=" + path + "; Max-Age=0; Secure; HttpOnly; SameSite=Lax";
interface Visit {
  seen: Map<string, string | undefined>;
  clear: Set<string>;
  upgrade?: string;
}

export function installAccountCookieTransition(
  app: FastifyInstance,
  options: {
    readonly publicOrigin: URL;
    readonly auth: ControlPlaneAuth;
    readonly accountCookieStage?: AccountCookieStage;
  },
): void {
  if (options.publicOrigin.protocol !== "https:") return;
  const stage = options.accountCookieStage ?? "prepare";
  const visits = new WeakMap<FastifyRequest, Visit>();

  app.addHook("onRequest", async (request) => {
    const header = request.headers.cookie;
    if (!header) return;
    const seen = new Map<string, string | undefined>();
    const recognized = new Map<string, Names>();
    const kept: string[] = [];
    for (const raw of header.split(";")) {
      const field = raw.trim(),
        equals = field.indexOf("=");
      const name = field.slice(0, equals < 0 ? undefined : equals).trim();
      const item = identify(name);
      if (!item) {
        kept.push(field);
        continue;
      }
      recognized.set(item.legacy, item);
      // A duplicate or empty current name still precludes legacy fallback.
      seen.set(name, seen.has(name) || equals < 0 ? undefined : field.slice(equals + 1));
    }
    if (!recognized.size) return;
    const visit: Visit = { seen, clear: new Set() };
    visits.set(request, visit);
    const account = request.headers.host === options.publicOrigin.host;
    if (account && seen.has(session.legacy) && !seen.has(session.current))
      request.log.info({ legacyAccountCookieOnly: 1, stage }, "Account cookie transition");
    for (const item of recognized.values()) {
      const modern = seen.has(item.current);
      const legacy = seen.has(item.legacy);
      if (legacy && (stage === "only-new" || (stage === "move" && modern)))
        visit.clear.add(remove(item.legacy, item.path));
      const value = modern
        ? seen.get(item.current)
        : stage !== "only-new"
          ? seen.get(item.legacy)
          : undefined;
      if (!value) {
        if (legacy && stage === "move") visit.clear.add(remove(item.legacy, item.path));
        continue;
      }
      const internal = item.legacy + "=" + value;
      if (item === session && !modern && account && stage === "move") {
        const valid = await options.auth.api.getSession({
          headers: new Headers({ cookie: internal }),
          query: { disableRefresh: true, disableCookieCache: true },
        });
        visit.clear.add(remove(item.legacy, item.path));
        if (!valid) continue;
        const expires =
          seen.has("__Secure-better-auth.dont_remember") ||
          seen.has("__Host-opensteer.dont_remember")
            ? ""
            : " Expires=" + new Date(valid.session.expiresAt).toUTCString() + ";";
        visit.upgrade =
          item.current + "=" + value + "; Path=/;" + expires + " Secure; HttpOnly; SameSite=Lax";
      }
      kept.push(internal);
    }
    if (kept.length) request.headers.cookie = kept.join("; ");
    else delete request.headers.cookie;
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const visit = visits.get(request);
    visits.delete(request);
    const raw = reply.getHeader("set-cookie");
    if (!raw && !visit?.clear.size) return payload;
    const clear = visit?.clear ?? new Set<string>();
    let upgrade = visit?.upgrade;
    const fields = [raw ?? []]
      .flat()
      .map(String)
      .map((field) => {
        const equals = field.indexOf("=");
        const item = identify(field.slice(0, equals));
        if (!item) return field;
        // A handler's sign-in, renewal or sign-out supersedes a pending copy.
        if (item === session) upgrade = undefined;
        if (stage === "prepare") {
          if (visit?.seen.has(item.current)) clear.add(remove(item.current, "/"));
          return field;
        }
        if (visit?.seen.has(item.legacy)) clear.add(remove(item.legacy, item.path));
        const host = item.current + field.slice(equals).replace(/;\s*Path=[^;]*/iu, "; Path=/");
        if (
          !/;\s*Secure(?:;|$)/iu.test(host) ||
          !/;\s*Path=\/(?:;|$)/iu.test(host) ||
          /;\s*Domain=/iu.test(host)
        )
          throw new Error("Invalid Account cookie attributes");
        return host;
      });
    if (upgrade) fields.push(upgrade);
    fields.push(...clear);
    if (clear.size) void reply.header("cache-control", "private, no-store");
    reply.removeHeader("set-cookie");
    void reply.header("set-cookie", fields);
    return payload;
  });
}
