import type { FastifyRequest } from "fastify";
import type { BrowserSurface } from "@opensteer/shared/browserCookies";
import type { ControlPlaneAuth } from "../auth/auth.js";
import { accountCookieTransition, type AccountCookieStage } from "./account-cookie-transition.js";

const broker = /^__Host-opensteer\.oauth\.hoa_[0-9a-f-]{36}$/u;
const states = ["state", "oauth_state"];

const previousSession = new WeakMap<FastifyRequest, string>();

/** Only for the transaction replacing a verified Portal sign-in. Never a credential. */
export function takePortalReplacement(request: FastifyRequest) {
  const previous = previousSession.get(request);
  previousSession.delete(request);
  if (!previous) return undefined;
  try {
    return decodeURIComponent(previous);
  } catch {
    return undefined;
  }
}

export function accountCookiePolicy(options: {
  readonly publicOrigin: URL;
  readonly portalOrigin: URL;
  readonly auth: ControlPlaneAuth;
  readonly accountCookieStage?: AccountCookieStage;
}) {
  const transition = accountCookieTransition(options);
  return (request: FastifyRequest): BrowserSurface => {
    const route = request.routeOptions.config?.browser;
    if (request.headers.host?.toLowerCase().replace(/\.$/u, "") === options.portalOrigin.host) {
      const origin = options.portalOrigin;
      const prefix = origin.protocol === "https:" ? "__Host-" : "";
      if (route !== "portal-return") return { origin };
      return {
        origin,
        flow: (name) => name === `${prefix}opensteer.portal-flow`,
        replacement: {
          name: `${prefix}opensteer.portal`,
          keep: (value) => previousSession.set(request, value),
        },
      };
    }
    const origin = options.publicOrigin;
    const prefix = origin.protocol === "https:" ? "__Host-opensteer" : "better-auth";
    return {
      origin,
      transition,
      flow: (name) =>
        (route === "provider-return" && states.some((kind) => name === `${prefix}.${kind}`)) ||
        (route === "broker-return" && broker.test(name)),
    };
  };
}
