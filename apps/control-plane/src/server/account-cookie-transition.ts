import type { FastifyRequest } from "fastify";
import type { CookieTransition } from "@opensteer/shared/browserCookies";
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

function brokerBinding(name: string): Names | undefined {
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

export function accountCookieTransition(options: {
  readonly publicOrigin: URL;
  readonly auth: ControlPlaneAuth;
  readonly accountCookieStage?: AccountCookieStage;
}): CookieTransition {
  // The broker always issues a Secure, path-bound cookie, even on loopback.
  // HTTP development sessions keep their plain names and never migrate.
  const https = options.publicOrigin.protocol === "https:";
  const stage = https ? (options.accountCookieStage ?? "prepare") : "prepare";
  const identify = (name: string) => (https ? names.get(name) : undefined) ?? brokerBinding(name);
  const visits = new WeakMap<FastifyRequest, Visit>();

  return {
    current: (name) => identify(name)?.current,
    legacyPath(name, writing) {
      const item = identify(name);
      return item && name === item.legacy && (writing || stage === "prepare")
        ? item.path
        : undefined;
    },
    async read(request, cookies) {
      const seen = new Map<string, string | undefined>();
      const recognized = new Map<string, Names>();
      const kept: string[] = [];
      for (const [name, value] of cookies) {
        const item = identify(name);
        if (!item) {
          if (value) kept.push(name + "=" + value);
          continue;
        }
        recognized.set(item.legacy, item);
        // The origin gate leaves an ambiguous or empty current name present but unusable.
        seen.set(name, value || undefined);
      }
      if (!recognized.size) return kept;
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
      return kept;
    },
    write(request, raw) {
      const visit = visits.get(request);
      visits.delete(request);
      const clear = visit?.clear ?? new Set<string>();
      let upgrade = visit?.upgrade;
      const fields = raw.map((field) => {
        const equals = field.indexOf("=");
        const item = identify(field.slice(0, equals));
        if (!item) return field;
        // A handler's sign-in, renewal or sign-out supersedes a pending copy.
        if (item === session) upgrade = undefined;
        // A provider return only sees flow cookies. When it actually writes or
        // clears a session, retire the other spelling even across a rollback.
        const replacing =
          item === session && request.routeOptions.config?.browser === "provider-return";
        if (stage === "prepare") {
          if (replacing || visit?.seen.has(item.current)) clear.add(remove(item.current, "/"));
          return field;
        }
        if (replacing || visit?.seen.has(item.legacy)) clear.add(remove(item.legacy, item.path));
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
      return { fields, noStore: clear.size > 0 };
    },
  };
}
