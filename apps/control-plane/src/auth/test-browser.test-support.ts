import { createHash } from "node:crypto";
import { opensteerAccountOAuthScopes, type opensteerDesktopClient } from "@opensteer/core";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";

/** One browser: it keeps cookies per site and asks for pages the way a browser does. */
export class TestBrowser {
  readonly #cookies = new Map<string, Map<string, string>>();
  readonly #server: FastifyInstance;
  readonly #accountOrigin: URL;
  readonly #agent: string;

  constructor(server: FastifyInstance, accountOrigin: URL, agent: string) {
    this.#server = server;
    this.#accountOrigin = accountOrigin;
    this.#agent = agent;
  }

  async open(url: URL): Promise<LightMyRequestResponse> {
    return this.#request(url, { method: "GET" });
  }

  /** Presses Continue on the page that asks whether to. */
  async accept(consent: URL): Promise<LightMyRequestResponse> {
    return this.post("/consent", { decision: "accept", oauth_query: consent.search.slice(1) });
  }

  /** Sends a form from one of the Account's own pages. */
  async post(path: string, fields: Record<string, string>): Promise<LightMyRequestResponse> {
    return this.#request(new URL(path, this.#accountOrigin), {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: this.#accountOrigin.origin,
      },
      method: "POST",
      payload: new URLSearchParams(fields).toString(),
    });
  }

  async postJson(path: string, fields: Record<string, string>): Promise<LightMyRequestResponse> {
    return this.#request(new URL(path, this.#accountOrigin), {
      headers: { "content-type": "application/json", origin: this.#accountOrigin.origin },
      method: "POST",
      payload: JSON.stringify(fields),
    });
  }

  async #request(
    url: URL,
    request: { method: "GET" | "POST"; headers?: Record<string, string>; payload?: string },
  ) {
    const jar = this.#cookies.get(url.host) ?? new Map<string, string>();
    this.#cookies.set(url.host, jar);
    const response = await this.#server.inject({
      ...request,
      headers: {
        accept: "text/html,application/xhtml+xml",
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
        host: url.host,
        "sec-fetch-mode": "navigate",
        "user-agent": this.#agent,
        ...request.headers,
      },
      url: url.pathname + url.search,
    });
    for (const cookie of [response.headers["set-cookie"] ?? []].flat()) {
      const [pair = "", ...attributes] = cookie.split(";");
      const name = pair.slice(0, pair.indexOf("="));
      if (attributes.some((attribute) => /^\s*max-age=0$/iu.test(attribute))) jar.delete(name);
      else jar.set(name, pair.slice(pair.indexOf("=") + 1));
    }
    return response;
  }
}

type NativeClient = typeof opensteerDesktopClient;

/** What an Opensteer app opens in the browser for "Continue with Google", or another choice. */
export function appRequest(
  accountOrigin: URL,
  client: NativeClient,
  choice: Record<string, string> = { login_hint: "google", provider: "google" },
) {
  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const state = createHash("sha256").update(verifier).update("state").digest("base64url");
  const url = new URL("/api/auth/oauth2/authorize", accountOrigin);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "login",
    ...choice,
    redirect_uri: client.accountCallback,
    resource: accountOrigin.origin,
    response_type: "code",
    scope: opensteerAccountOAuthScopes.join(" "),
    state,
  }).toString();
  return { state, url, verifier };
}

/** The app exchanges the answer it was given for its own tokens. */
export function exchangeCode(
  server: FastifyInstance,
  accountOrigin: URL,
  client: NativeClient,
  verifier: string,
  answer: URL,
): Promise<LightMyRequestResponse> {
  return server.inject({
    headers: { "content-type": "application/x-www-form-urlencoded", host: accountOrigin.host },
    method: "POST",
    payload: new URLSearchParams({
      client_id: client.clientId,
      code: answer.searchParams.get("code") ?? "",
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: client.accountCallback,
      resource: accountOrigin.origin,
    }).toString(),
    url: "/api/auth/oauth2/token",
  });
}

/** Google's token endpoint, signing in whoever it is told to. */
export function googleTokenAnswer(person: Record<string, unknown>): Response {
  const now = Math.floor(Date.now() / 1_000);
  const claims = {
    aud: "test-google-client",
    email_verified: true,
    exp: now + 3_600,
    iat: now,
    iss: "https://accounts.google.com",
    ...person,
  };
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return Response.json({
    access_token: "google-access-token",
    expires_in: 3_600,
    id_token: `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.signature`,
    scope: "openid email profile",
    token_type: "Bearer",
  });
}
