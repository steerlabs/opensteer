import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

type Claims = Record<string, unknown>;

/** What a provider says about the person signing in there, and how it can misbehave. */
export interface ScriptedPerson {
  readonly sub: string;
  readonly email: string;
  /** Added to, or taken from (`undefined`), what this provider's ID token says. */
  readonly idToken?: Claims;
  /** The same for its userinfo answer. */
  readonly profile?: Claims;
}

const tenant = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
export const otherTenant = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";

/** The three shapes, each as its provider documents its own claims and addresses. */
const shapes = {
  okta: (host: string) => ({
    issuer: `https://${host}`,
    authorize: `https://${host}/oauth2/v1/authorize`,
    token: `https://${host}/oauth2/v1/token`,
    keys: `https://${host}/oauth2/v1/keys`,
    userinfo: `https://${host}/oauth2/v1/userinfo`,
    idToken: { email_verified: true, idp: "00o1a2b3c4d5e6f7g8h9", ver: 1, amr: ["pwd", "mfa"] },
    profile: { email_verified: true, locale: "en-US", name: "Ada Lovelace" },
  }),
  entra: () => ({
    issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
    authorize: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    token: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    keys: `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
    userinfo: "https://graph.microsoft.com/oidc/userinfo",
    // Entra says neither `email_verified` nor, for a member, `idp`.
    idToken: { tid: tenant, oid: randomUUID(), ver: "2.0" },
    profile: { name: "Ada Lovelace", given_name: "Ada", family_name: "Lovelace" },
  }),
  google: (domain: string) => ({
    issuer: "https://accounts.google.com",
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    keys: "https://www.googleapis.com/oauth2/v3/certs",
    userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
    idToken: { email_verified: true, hd: domain },
    profile: { email_verified: true, hd: domain, name: "Ada Lovelace" },
  }),
} as const;

/**
 * An OIDC provider that checks what a real one checks: the client and its secret, the registered
 * return address, the PKCE verifier, and that a code is used once.
 */
export class ScriptedProvider {
  readonly clientId = `client-${randomUUID()}`;
  clientSecret = `secret-${randomUUID()}`;
  readonly shape: ReturnType<(typeof shapes)[keyof typeof shapes]>;
  /** Every code this provider's token endpoint was handed. */
  readonly codesSeen: string[] = [];
  /** Signs the next ID tokens with a key its key set doesn't have. */
  forged = false;
  /** The address whose answers, right in themselves, are 3 MiB long. */
  endless: "token" | "keys" | "userinfo" | undefined;
  /** What it says about a client secret it doesn't take, as people are meant to read it. */
  wrongSecret = "The client secret supplied for a confidential client is invalid.";
  readonly #keys = generateKeyPair("RS256");
  readonly #strangerKeys = generateKeyPair("RS256");
  readonly #codes = new Map<string, { person: ScriptedPerson; request: URLSearchParams }>();
  readonly #tokens = new Map<string, ScriptedPerson>();

  constructor(kind: keyof typeof shapes, name: string) {
    this.shape = shapes[kind](name);
  }

  /** The person signs in at this provider: the address it sends the browser back to. */
  signIn(authorize: URL, person: ScriptedPerson): URL {
    if (`${authorize.origin}${authorize.pathname}` !== this.shape.authorize)
      throw new Error(`${authorize.href} is not this provider's sign-in`);
    const request = authorize.searchParams;
    if (request.get("client_id") !== this.clientId) throw new Error("Unknown client");
    const code = randomUUID();
    this.#codes.set(code, { person, request });
    const back = new URL(request.get("redirect_uri") ?? "");
    back.searchParams.set("code", code);
    back.searchParams.set("state", request.get("state") ?? "");
    return back;
  }

  /** This provider's answer to a request from the Account, or null when it isn't its address. */
  async answer(request: Request): Promise<Response | null> {
    const answer = await this.#answer(request);
    const { origin, pathname } = new URL(request.url);
    if (!answer || !this.endless || `${origin}${pathname}` !== this.shape[this.endless])
      return answer;
    return new Response((await answer.text()).padEnd(3 * 1024 * 1024), answer);
  }

  async #answer(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const address = `${url.origin}${url.pathname}`;
    const { shape } = this;
    if (address === `${shape.issuer}/.well-known/openid-configuration`)
      return Response.json({
        issuer: shape.issuer,
        authorization_endpoint: shape.authorize,
        token_endpoint: shape.token,
        jwks_uri: shape.keys,
        userinfo_endpoint: shape.userinfo,
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      });
    if (address === shape.keys) {
      const { publicKey } = await this.#keys;
      return Response.json({ keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "k" }] });
    }
    if (address === shape.userinfo) {
      const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      const person = this.#tokens.get(token);
      if (!person) return new Response(null, { status: 401 });
      const { sub, email } = person;
      return Response.json({ sub, email, ...shape.profile, ...person.profile });
    }
    return address === shape.token ? this.#token(request) : null;
  }

  async #token(request: Request): Promise<Response> {
    const refuse = (error: string, error_description: string) =>
      Response.json({ error, error_description }, { status: 400 });
    const form = new URLSearchParams(await request.text());
    const code = form.get("code") ?? "";
    this.codesSeen.push(code);
    const basic = Buffer.from(
      request.headers.get("authorization")?.replace("Basic ", "") ?? "",
      "base64",
    ).toString();
    if (basic !== `${this.clientId}:${this.clientSecret}`)
      return refuse("invalid_client", this.wrongSecret);
    const issued = this.#codes.get(code);
    this.#codes.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    if (
      !issued ||
      form.get("redirect_uri") !== issued.request.get("redirect_uri") ||
      createHash("sha256").update(verifier).digest("base64url") !==
        issued.request.get("code_challenge")
    )
      return refuse("invalid_grant", "The authorization code is invalid or has expired.");
    const { person } = issued;
    const accessToken = randomUUID();
    this.#tokens.set(accessToken, person);
    const claims = {
      iss: this.shape.issuer,
      aud: this.clientId,
      sub: person.sub,
      email: person.email,
      name: "Ada Lovelace",
      ...this.shape.idToken,
      ...person.idToken,
    } as JWTPayload;
    const { privateKey } = await (this.forged ? this.#strangerKeys : this.#keys);
    return Response.json({
      access_token: accessToken,
      expires_in: 3_600,
      id_token: await new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "k" })
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(privateKey),
      token_type: "Bearer",
    });
  }
}
