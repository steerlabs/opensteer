import type { FastifyRequest } from "fastify";
import { isLoopbackHostname } from "@opensteer/core";
import type { BrowserSurface } from "@opensteer/shared/browserCookies";
import { hasAppAuthority } from "../plugins/plugin-page-gateway.js";
import { mcpBrowserCookie, mcpSecureBrowserCookie } from "../mcp/connections/connection-oauth.js";
import { shellRecovery } from "./static-distribution.js";
import { isBareLoopbackHost } from "../identity/auth.js";

export function homeCookiePolicy(dependencies: {
  readonly discovery: { readonly document: { readonly canonicalOrigin: string } };
  readonly homeOrigins?: () => readonly string[];
  readonly appRealOrigins: boolean;
  readonly appHostSuffix?: string;
}) {
  const canonical = new URL(dependencies.discovery.document.canonicalOrigin);
  const app = {
    realOrigins: dependencies.appRealOrigins,
    appHostSuffix: dependencies.appHostSuffix,
  };
  return (request: FastifyRequest): BrowserSurface | "isolated-app" => {
    if (hasAppAuthority(request.headers, app)) return "isolated-app";
    const host = request.headers.host?.toLowerCase();
    const active = dependencies.homeOrigins?.().find((value) => new URL(value).host === host);
    const origin = active ? new URL(active) : canonical;
    const secure = origin.protocol === "https:";
    const route = request.routeOptions.config?.browser;
    const prefix = secure ? "__Host-" : "";
    const identity = secure ? "__Host-opensteer" : "better-auth";
    return {
      origin,
      directReads: true,
      loopback: isLoopbackHostname(canonical.hostname) && isBareLoopbackHost(host),
      ...(route === "shell" ? { shell: shellRecovery(request, origin) } : {}),
      flow: (name) => {
        if (route === "identity-return")
          return (
            name === `${identity}.state` ||
            name === `${identity}.oauth_state` ||
            name === `${prefix}opensteer.admission`
          );
        if (route === "integration-return")
          return name.startsWith(`${prefix}opensteer_integration_authorization_`);
        return (
          route === "mcp-return" && name === (secure ? mcpSecureBrowserCookie : mcpBrowserCookie)
        );
      },
    };
  };
}
