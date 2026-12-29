import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect } from "vitest";
import { browserAppScopes, type BrowserApp } from "./browser-app.js";
import type { cloudComputerFixture } from "./cloud-computers.test-support.js";

export const computerApp = {
  clientId: "example-browser",
  name: "Example Browser",
  redirectUri: "com.example.browser:/oauth/callback",
};
export const scope = browserAppScopes.join(" ");

/** Signs a person in to a native app of the service's owner as the app does it, page and all. */
export function browserAppSignIn(
  f: ReturnType<typeof cloudComputerFixture>,
  defaultApp: BrowserApp,
) {
  const { publicOrigin } = f;
  type Person = Awaited<ReturnType<typeof f.createAccount>>;

  async function authorize(account: Person | undefined, app: BrowserApp, asked = scope) {
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      client_id: app.clientId,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      redirect_uri: app.redirectUri,
      resource: publicOrigin.origin,
      response_type: "code",
      scope: asked,
      state: randomUUID(),
    });
    const response = await f.http({
      method: "GET",
      url: `/api/auth/oauth2/authorize?${query}`,
      headers: { ...account?.headers, accept: "application/json" },
      redirect: "manual",
    });
    if (!account) expect(response.statusCode, response.body).toBe(200);
    const location = response.headers.location ?? response.json().url;
    return { verifier, location: new URL(location, publicOrigin) };
  }
  const token = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
    f.http({
      method: "POST",
      url: "/api/auth/oauth2/token",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      payload: new URLSearchParams({ resource: publicOrigin.origin, ...fields }).toString(),
    });
  /** Up to the app's callback, with the page in between where the Account shows it. */
  async function allow(account: Person, app: BrowserApp) {
    const { verifier, location } = await authorize(account, app);
    let callback = location;
    if (location.pathname === "/consent") {
      const consent = await f.http({
        method: "POST",
        url: "/consent",
        headers: { ...account.headers, "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({
          decision: "accept",
          oauth_query: location.search.slice(1),
        }).toString(),
        redirect: "manual",
      });
      expect(consent.statusCode, consent.body).toBe(302);
      callback = new URL(consent.headers.location!);
    }
    expect(callback.href.split("?")[0]).toBe(app.redirectUri);
    expect(callback.searchParams.get("iss")).toBe(publicOrigin.origin);
    return {
      asked: location.pathname === "/consent",
      redeem: (redirectUri = app.redirectUri) =>
        token({
          client_id: app.clientId,
          code: callback.searchParams.get("code")!,
          code_verifier: verifier,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
        }),
    };
  }
  async function signIn(account: Person, app = defaultApp) {
    const answer = await (await allow(account, app)).redeem();
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json() as { access_token: string; refresh_token: string; scope: string };
  }
  const renew = (refresh: string, app = defaultApp, headers = {}, asked = scope) =>
    token(
      {
        client_id: app.clientId,
        grant_type: "refresh_token",
        refresh_token: refresh,
        scope: asked,
      },
      headers,
    );
  async function ask(
    method: "GET" | "POST",
    path: string,
    headers: Record<string, string>,
    payload: object = {},
  ) {
    const response = await f.http({
      method,
      url: `/v1/cloud-browser/${path}`,
      headers,
      ...(method === "POST" ? { payload } : {}),
    });
    return [response.statusCode, response.body ? response.json() : undefined];
  }
  const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
  return { allow, ask, authorize, bearer, renew, signIn, token };
}
