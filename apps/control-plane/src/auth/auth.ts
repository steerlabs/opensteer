import { createHash } from "node:crypto";
import { AccountProfiles } from "../account/account-profiles.js";
import { resolveSigningKey } from "better-auth/plugins/jwt";
import { SignJWT } from "jose";
import { z } from "zod";
import { oauthProvider } from "@better-auth/oauth-provider";
import {
  ControlPlaneAccountIdSchema,
  controlPlaneOAuthScopes,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  NativeOAuthRegistrationMetadataSchema,
  opensteerMobileOAuthClientId,
  opensteerAccountOAuthScopes,
  normalizeIdentityEmail,
  personNameFromSignIn,
  type AccountSignInProvider,
  type NativeOAuthApplication,
} from "@opensteer/core";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import type { JWTPayload } from "jose";
import type { Kysely, Transaction } from "kysely";
import { ControlPlaneError } from "../server/errors.js";
import {
  companyCallbackPath,
  companySignIn,
  companySignInErrors,
  type CompanySignInOptions,
} from "../companies/company-sign-in.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { appleOrigin } from "./apple-sign-in.js";
import { isOfficialNativeReference } from "../database/store.js";
import {
  browserAppScope,
  browserAppScopes,
  isBrowserAppReference,
  type BrowserApp,
} from "../cloud-computers/browser-app.js";
import {
  appReviewSignIn,
  appReviewSignInPath,
  type AppReviewSignInConfig,
} from "./app-review-sign-in.js";
import { deleteRefreshTokens } from "./refresh-tokens.js";
import { parseSignInProvider, signInProviderFromAuthContext } from "./sign-in-provider.js";

const RenewalId = z.base64url().length(43);

const accountJwks = {
  gracePeriod: 30 * 24 * 60 * 60,
  keyPairConfig: { alg: "EdDSA", crv: "Ed25519" },
  rotationInterval: 90 * 24 * 60 * 60,
} as const;
const accountJwksSchema = { jwks: { modelName: "authJwks" } } as const;

export const controlPlaneAuthPath = "/api/auth";
/** The Account's page for a sign-in that failed. Better Auth adds what happened as `error`. */
export const signInFailedPath = "/sign-in/failed";
/**
 * Freshness window for the one route that still requires a recent Account
 * authentication: full Account deletion, the single unrecoverable
 * identity-destroying mutation. Every other Account mutation authenticates
 * without a freshness requirement.
 */
export const freshAccountSessionMilliseconds = 15 * 60 * 1_000;
const maximumAuthenticationClockSkewMilliseconds = 60 * 1_000;

interface ControlPlaneAuthConfig {
  readonly authSecret: string;
  readonly publicOrigin: URL;
  readonly googleClientId?: string;
  readonly googleClientSecret?: string;
  readonly appReview?: AppReviewSignInConfig;
  readonly syntheticSignIn?: AppReviewSignInConfig;
  /** Minted before this runs; a process that outlives the secret needs a restart. */
  readonly apple?: { readonly clientId: string; readonly clientSecret: string };
  readonly browserApps?: readonly BrowserApp[];
  /** Without it there is no company sign-in. */
  readonly companySignIn?: CompanySignInOptions;
}

/** Clients whose grant is their own credential, and outlives the browser session that approved it. */
const isNativeReference = (referenceId: string | null) =>
  isOfficialNativeReference(referenceId) || isBrowserAppReference(referenceId);

// Better Auth prefixes this configured name with __Secure- on HTTPS. Keep the
// configured name stable so existing browser sessions remain readable.
function accountSessionCookieName(publicOrigin: URL): string {
  return publicOrigin.protocol === "https:" ? "__Host-opensteer.account" : "opensteer.account";
}

const signInScopes = ["openid", "email", "profile"];

// Keep the provider identity. Apple's refresh token is used for Account deletion.
function signInAccount(account: {
  providerId?: string | undefined;
  scope?: string | null | undefined;
}) {
  const granted = account.scope?.split(/[\s,]+/u);
  return {
    data: {
      idToken: undefined,
      accessToken: undefined,
      accessTokenExpiresAt: undefined,
      ...(account.providerId === "apple"
        ? {}
        : { refreshToken: undefined, refreshTokenExpiresAt: undefined }),
      scope: signInScopes.filter((scope) => granted?.includes(scope)).join(",") || undefined,
    },
  };
}

export function createControlPlaneAuth(
  database: Kysely<ControlPlaneDatabaseSchema>,
  config: ControlPlaneAuthConfig,
) {
  if (Boolean(config.googleClientId) !== Boolean(config.googleClientSecret)) {
    throw new Error("Google Account authentication requires both OAuth credentials");
  }
  const secure = config.publicOrigin.protocol === "https:";
  const databaseOption = {
    db: database,
    transaction: true,
    type: "postgres",
  } as unknown as BetterAuthOptions["database"];
  /**
   * Whose Account this is: the synthetic purchase's, a company's or neither. Better Auth looks it
   * up in the transaction it has open: a first sign-in makes the person and their account in one,
   * and asking the pool for a second connection there would let a few people signing up at once
   * block each other.
   */
  const findAccount = async (userId: string) => {
    const { internalAdapter } = await auth.$context;
    return (await internalAdapter.findUserById(userId)) as {
      readonly syntheticAt?: Date | null;
      readonly companyId?: string | null;
    } | null;
  };
  const auth = betterAuth({
    account: {
      // Account records can predate their first Google or Apple sign-in, so a provider links its
      // verified email to the existing record. None is trusted to link one it calls unverified.
      accountLinking: {
        enabled: true,
        requireLocalEmailVerified: true,
      },
      encryptOAuthTokens: true,
      modelName: "authAccounts",
      storeAccountCookie: false,
    },
    advanced: {
      cookies: {
        session_token: {
          attributes: { httpOnly: true, path: "/", sameSite: "lax", secure },
          name: accountSessionCookieName(config.publicOrigin),
        },
      },
      crossSubDomainCookies: { enabled: false },
      defaultCookieAttributes: { httpOnly: true, path: "/", sameSite: "lax", secure },
      disableCSRFCheck: false,
      disableOriginCheck: false,
      database: {
        generateId: ({ model }) => {
          if (model === "user") return `acct_${crypto.randomUUID()}`;
          if (model === "session") return internalAuthId("acs");
          if (model === "account") return internalAuthId("aca");
          if (model === "verification") return internalAuthId("acv");
          if (model === "jwks") return internalAuthId("jwk");
          if (model === "oauthClient") return internalAuthId("oac");
          if (model === "oauthRefreshToken") return internalAuthId("ort");
          if (model === "oauthAccessToken") return internalAuthId("oat");
          if (model === "oauthConsent") return internalAuthId("ocn");
          return internalAuthId("bat");
        },
      },
      useSecureCookies: secure,
    },
    appName: "Opensteer",
    // Better Auth can log raw provider errors and callback state. Keep the event and severity.
    logger: {
      level: "warn",
      log: (level) => {
        if (level === "error") console.error("Account authentication library error");
        if (level === "warn") console.warn("Account authentication library warning");
      },
    },
    basePath: controlPlaneAuthPath,
    baseURL: config.publicOrigin.origin,
    // Without it a failed sign-in goes to the Account's root, and from there to the website.
    onAPIError: { errorURL: new URL(signInFailedPath, config.publicOrigin).toString() },
    database: databaseOption,
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (
          context.path === "/sign-in/social" &&
          (context.body?.provider === "google" || context.body?.provider === "apple")
        ) {
          context.body.scopes = [];
          context.body.additionalParams = undefined;
          context.body.loginHint = undefined;
        }
      }),
    },
    databaseHooks: {
      account: {
        create: {
          // The synthetic purchase's Account signs in only through its own sign-in: no Google,
          // Apple or other sign-in is ever linked into it, whoever holds that email.
          // Nor is one linked by email into an Account that signs in with its company.
          before: async (account) => {
            const existing = await findAccount(account.userId);
            if (existing?.syntheticAt != null) return false;
            if (existing?.companyId && existing.companyId !== account.providerId)
              throw new APIError("FORBIDDEN", {
                code: companySignInErrors.companyAccount,
                message: "This Account signs in with its company",
              });
            return signInAccount(account);
          },
        },
        update: { before: async (account) => signInAccount(account) },
      },
      session: {
        create: {
          // A marked Account is the synthetic purchase's: only its own sign-in opens a session
          // for it, never Google, Apple or a provider link however it came to exist.
          before: async (session, context) => {
            if (context?.path === appReviewSignInPath) return undefined;
            if ((await findAccount(session.userId))?.syntheticAt != null) return false;
            const signInProvider = signInProviderFromAuthContext(context);
            return signInProvider ? { data: { ...session, signInProvider } } : undefined;
          },
        },
        // Ending a browser session deletes its access tokens and keeps the apps it signed in:
        // their offline_access grants outlive it, unbound (OIDC Back-Channel Logout §2.7).
        // The foreign keys carry this for every path that deletes a session.
      },
      user: {
        create: {
          before: async (user, context) => {
            const email = normalizeIdentityEmail(user.email);
            return {
              data: {
                ...user,
                email,
                name: personNameFromSignIn(user.name, email),
                // The company's provider vouched for the email, on a domain the company proved.
                ...(context?.path === `${companyCallbackPath}:providerId`
                  ? { companyId: context.params?.providerId, emailVerified: true }
                  : {}),
              },
            };
          },
        },
      },
    },
    disabledPaths: [
      ...(config.appReview || config.syntheticSignIn ? [] : ["/sign-in/app-review"]),
      "/change-email",
      "/change-password",
      "/delete-user",
      "/account-info",
      "/get-access-token",
      "/list-accounts",
      "/link-social",
      "/refresh-token",
      "/reset-password",
      "/request-password-reset",
      "/set-password",
      "/sign-in/email",
      "/sign-up/email",
      "/unlink-account",
      // A name changes only through AccountProfiles, which numbers every change.
      "/update-user",
    ],
    emailAndPassword: { enabled: false },
    plugins: [
      ...(config.appReview || config.syntheticSignIn
        ? [
            appReviewSignIn(
              [
                config.appReview,
                config.syntheticSignIn && { ...config.syntheticSignIn, synthetic: true as const },
              ].filter((account): account is AppReviewSignInConfig => account !== undefined),
            ),
          ]
        : []),
      // The provider uses the JWT issuer; pin it across both public hostnames.
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          audience: config.publicOrigin.origin,
          issuer: config.publicOrigin.origin,
        },
        jwks: accountJwks,
        schema: accountJwksSchema,
      }),
      oauthProvider({
        accessTokenExpiresIn: 5 * 60,
        allowDynamicClientRegistration: false,
        allowPublicClientPrelogin: false,
        allowUnauthenticatedClientRegistration: false,
        codeExpiresIn: 5 * 60,
        consentPage: "/consent",
        clientPrivileges: async () => false,
        grantTypes: ["authorization_code", "refresh_token"],
        idTokenExpiresIn: 10 * 60,
        loginPage: "/sign-in",
        // A suspended phone can miss the reply after a rotation commits. Only the
        // original mobile operation can collect it while its successor is still active.
        // Keep the general provider reuse interval at zero, including for old builds.
        refreshOperation: (clientId, headers, scope) => {
          const scopes =
            clientId === opensteerMobileOAuthClientId
              ? opensteerAccountOAuthScopes
              : config.browserApps?.some((app) => app.clientId === clientId)
                ? browserAppScopes
                : undefined;
          const inOrder = (list: readonly string[]) => [...list].sort().join(" ");
          if (!scopes || inOrder(scope?.split(" ") ?? []) !== inOrder(scopes)) return;
          const id = RenewalId.safeParse(headers?.get("x-opensteer-renewal")).data;
          if (!id) return;
          return {
            binding: createHash("sha256").update(id).digest("base64url"),
            seconds: 24 * 60 * 60,
          };
        },
        // A refused renewal can retire several generations.
        deleteRefreshTokens: (grant) =>
          deleteRefreshTokens(
            database,
            "authorizationCodeId" in grant
              ? { authorizationCodeId: grant.authorizationCodeId }
              : {
                  clientId: grant.clientId,
                  userId: ControlPlaneAccountIdSchema.parse(grant.userId),
                },
          ),
        refreshTokenExpiresIn: 30 * 24 * 60 * 60,
        schema: {
          oauthAccessToken: { modelName: "oauthAccessTokens" },
          oauthClient: {
            fields: { requirePKCE: "requirePkce" },
            modelName: "oauthClients",
          },
          oauthConsent: { modelName: "oauthConsents" },
        },
        // What any client could ask for. Each has a list of its own in its registration.
        scopes: [
          ...controlPlaneOAuthScopes,
          ...(config.browserApps?.length ? [browserAppScope] : []),
        ],
        storeClientSecret: "hashed",
        storeTokens: "hashed",
        // A single browser session can authorize the same app more than once.
        // Bind its JWT to the provider's stable grant identifier, which survives
        // refresh rotation even when two grants were issued in the same second.
        extensions: [
          {
            claims: {
              accessToken: ({ authorizationCodeId, client }) =>
                isNativeReference(client.referenceId ?? null) && authorizationCodeId !== undefined
                  ? { grant_id: authorizationCodeId }
                  : {},
            },
          },
        ],
        resources: [config.publicOrigin.origin],
        // Existing clients have no resource links, and all use the Account API.
        enforcePerClientResources: false,
        // 1.7 moved profile and email claims to userinfo, but released desktop
        // and mobile clients read the Account email from the ID token.
        customIdTokenClaims: async ({ user, scopes }) =>
          scopes.includes("email") ? { email: user.email } : {},
      }),
      ...(config.companySignIn ? companySignIn(config.companySignIn) : []),
    ],
    rateLimit: {
      customRules: {
        "/callback/apple": { max: 30, window: 60 },
        "/callback/google": { max: 30, window: 60 },
        "/oauth2/authorize": { max: 60, window: 60 },
        "/oauth2/token": { max: 30, window: 60 },
        "/sign-in/social": { max: 30, window: 60 },
        "/sign-in/app-review": { max: 30, window: 60 },
        // A company's whole office shares one address, and signs in on the same morning.
        "/sign-in/sso": { max: 300, window: 60 },
        [`${companyCallbackPath}*`]: { max: 300, window: 60 },
      },
      enabled: true,
      max: 300,
      modelName: "authRateLimits",
      storage: "database",
      window: 60,
    },
    secret: config.authSecret,
    session: {
      additionalFields: {
        signInProvider: { type: "string", required: false, input: false, returned: false },
      },
      cookieCache: { enabled: false },
      expiresIn: 30 * 24 * 60 * 60,
      freshAge: freshAccountSessionMilliseconds / 1_000,
      modelName: "authSessions",
      updateAge: 24 * 60 * 60,
    },
    socialProviders: {
      ...(config.apple ? { apple: config.apple } : {}),
      ...(config.googleClientId && config.googleClientSecret
        ? {
            google: {
              clientId: config.googleClientId,
              clientSecret: config.googleClientSecret,
              disableDefaultScope: true,
              scope: signInScopes,
              includeGrantedScopes: false,
              // Account selection preserves explicit interaction;
              // the Opensteer authorization server remains the freshness
              // authority for prompt=login.
              prompt: "select_account",
            },
          }
        : {}),
    },
    // Apple answers by posting from its own origin, and any cookie the edge set on
    // this host makes that post subject to the origin check.
    trustedOrigins: [config.publicOrigin.origin, ...(config.apple ? [appleOrigin] : [])],
    user: {
      // The synthetic purchase's mark (`app-review-sign-in.ts`): set only by the insert of its
      // own Account, never by a request, never in a response.
      additionalFields: {
        syntheticAt: { type: "date", required: false, input: false, returned: false },
        // The company whose sign-in opens this Account, set only by that sign-in.
        companyId: { type: "string", required: false, input: false, returned: false },
      },
      deleteUser: { enabled: false },
      fields: { name: "displayName" },
      modelName: "users",
      // Better Auth refuses to link an unverified address. A new Account for one is refused in the
      // same words, or the answer would say which addresses have an Account. The plugin calls every
      // address of a company's provider unverified: `companyPerson` asked before whether it is.
      validateUserInfo: ({ user, source }) =>
        source.method !== "sso-oidc" &&
        source.action === "create-user" &&
        user.emailVerified !== true
          ? { error: "account_not_linked" }
          : undefined,
    },
    verification: { modelName: "authVerifications" },
  });
  return auth;
}

export type ControlPlaneAuth = ReturnType<typeof createControlPlaneAuth>;

/** Account's name service, signing with the same key as every other Account JWT. */
export function createAccountProfiles(
  auth: ControlPlaneAuth,
  database: Kysely<ControlPlaneDatabaseSchema>,
  issuer: URL,
): AccountProfiles {
  return new AccountProfiles({
    database,
    issuer,
    sign: async (payload) => (await auth.api.signJWT({ body: { payload } })).token,
  });
}

/** What a verified credential says of itself. Whether it still holds, only the database knows. */
interface AccountCredential {
  readonly accountId: ControlPlaneAccountId;
  /** The browser session it was issued to. */
  readonly sessionId: string | null;
  /** The app it was issued to; `null` for a browser session itself. */
  readonly clientId: string | null;
  /** `null` for an app's grant from before 1.7, which had no name; absent before tokens said. */
  readonly grantId?: string | null;
  readonly issuedAt: number | null;
}

export interface AccountPrincipal {
  readonly accountId: ControlPlaneAccountId;
  readonly credential: AccountCredential;
  /**
   * Which signed Opensteer application this credential belongs to, read from
   * the registration rather than from the token, and `null` for a browser
   * session or the portal's own client. Routes that exist for one application
   * — push registration is the phone's alone — check it.
   */
  readonly application: NativeOAuthApplication | null;
  readonly kind: "bearer" | "session";
  /** The browser session behind this credential; `null` once an app's grant has outlived it. */
  readonly sessionId: string | null;
  /** A named grant from a registered native app, verified alongside its bearer token. */
  readonly nativeGrant?: { readonly clientId: string; readonly authorizationCodeId: string };
  /** A session-bound client's refresh grant, when named. */
  readonly authorizationCodeId?: string;
  /** Present when already read from `authSessions`; undefined when not yet queried. */
  readonly signInProvider?: AccountSignInProvider | null;
  /** When the person last signed in, read only when `signedInAt` is asked for. */
  readonly signedInAt?: Date;
}

export class ControlPlaneAuthenticator {
  readonly #auth: ControlPlaneAuth;
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;
  readonly #issuer: string;

  constructor(
    auth: ControlPlaneAuth,
    database: Kysely<ControlPlaneDatabaseSchema>,
    publicOrigin: URL,
  ) {
    this.#auth = auth;
    this.#database = database;
    this.#issuer = publicOrigin.origin;
  }

  async authenticate(
    headers: Headers,
    options: {
      /** Only `DELETE /v1/account` requires a recent Account authentication. */
      readonly fresh?: boolean;
      /** Read when the person last signed in (a Home session grant carries it). */
      readonly signedInAt?: boolean;
      readonly mutation?: boolean;
      readonly scope?: string;
    } = {},
  ): Promise<AccountPrincipal> {
    const authorization = headers.get("authorization");
    if (authorization?.startsWith("Bearer ")) {
      const token = authorization.slice("Bearer ".length);
      if (token.startsWith("osc_") || token.startsWith("ost_")) {
        throw new ControlPlaneError("unauthorized", "An account token is required");
      }
      let payload: JWTPayload;
      try {
        const verified = await this.#auth.api.verifyJWT({
          body: { issuer: this.#issuer, token },
        });
        if (!verified.payload) throw new Error("JWT verification failed");
        payload = verified.payload;
      } catch (error) {
        throw new ControlPlaneError("unauthorized", "Account token is invalid", { cause: error });
      }
      const grantedScopes =
        typeof payload.scope === "string" ? new Set(payload.scope.split(" ")) : new Set<string>();
      if (options.scope && !grantedScopes.has(options.scope)) {
        throw new ControlPlaneError("forbidden", "Account token scope is insufficient");
      }
      const subject = ControlPlaneAccountIdSchema.safeParse(payload.sub);
      if (!subject.success) {
        throw new ControlPlaneError("unauthorized", "Account token subject is invalid");
      }
      const credential: AccountCredential = {
        accountId: subject.data,
        sessionId: typeof payload.sid === "string" ? payload.sid : null,
        clientId: typeof payload.azp === "string" ? payload.azp : null,
        ...(typeof payload.grant_id === "string" || payload.grant_id === null
          ? { grantId: payload.grant_id }
          : {}),
        issuedAt:
          typeof payload.iat === "number" && Number.isSafeInteger(payload.iat) ? payload.iat : null,
      };
      const { application, browserApp, grantName, native, session } = await requireSignIn(
        this.#database,
        credential,
      );
      // Such an app may open its person's own cloud browser and do nothing else, so a route that
      // asks for no scope refuses it too; and that right is nobody else's, whatever a token says.
      if (browserApp !== (options.scope === browserAppScope))
        throw new ControlPlaneError("forbidden", "Account token scope is insufficient");
      if (options.signedInAt && !session.authTime) {
        throw new ControlPlaneError("unauthorized", "Account token grant is invalid");
      }
      if (options.fresh && !isRecentAccountAuthentication(session.authTime)) {
        throw new ControlPlaneError(
          "recent_sign_in_required",
          "Recent Opensteer Account sign-in is required",
        );
      }
      return {
        accountId: subject.data,
        application,
        credential,
        kind: "bearer",
        sessionId: session.sessionId,
        ...(native && session.clientId && grantName
          ? { nativeGrant: { clientId: session.clientId, authorizationCodeId: grantName } }
          : typeof credential.grantId === "string"
            ? { authorizationCodeId: credential.grantId }
            : {}),
        signInProvider: parseSignInProvider(session.signInProvider) ?? null,
        ...(options.signedInAt && session.authTime ? { signedInAt: session.authTime } : {}),
      };
    }

    if (options.scope === browserAppScope)
      throw new ControlPlaneError("unauthorized", "An app's own token is required");
    if (options.mutation && headers.get("origin") !== this.#issuer) {
      throw new ControlPlaneError("forbidden", "Request origin is not allowed");
    }
    const session = await this.#auth.api.getSession({ headers });
    if (!session) throw new ControlPlaneError("unauthorized", "Sign in is required");
    if (options.fresh) {
      const createdAt = new Date(session.session.createdAt);
      if (!isRecentAccountAuthentication(createdAt)) {
        throw new ControlPlaneError(
          "recent_sign_in_required",
          "Recent Opensteer Account sign-in is required",
        );
      }
    }
    const accountId = ControlPlaneAccountIdSchema.parse(session.user.id);
    return {
      accountId,
      application: null,
      credential: { accountId, sessionId: session.session.id, clientId: null, issuedAt: null },
      kind: "session",
      sessionId: session.session.id,
      ...(options.signedInAt ? { signedInAt: new Date(session.session.createdAt) } : {}),
    };
  }
}

/**
 * The one answer to whether a credential still signs its person in: read at every request, and
 * again by a route that has to know it is still so (`holdSignIn`).
 */
async function requireSignIn(
  database: Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>,
  { accountId, clientId, grantId, issuedAt, sessionId }: AccountCredential,
) {
  // Read the account, session, client and grant in one snapshot. The browser
  // session may back several independent grants, even for the same application.
  const now = new Date();
  const session = await database
    .selectFrom("users as account")
    .leftJoin("authSessions as session", (join) =>
      join
        .on("session.id", "=", sessionId ?? "")
        .onRef("session.userId", "=", "account.id")
        .on("session.expiresAt", ">", now),
    )
    .leftJoin("oauthClients as client", (join) => join.on("client.clientId", "=", clientId ?? ""))
    .leftJoin("oauthRefreshToken as grant", (join) => {
      const active = join
        .onRef("grant.clientId", "=", "client.clientId")
        .onRef("grant.userId", "=", "account.id")
        .on("grant.revoked", "is", null)
        .on("grant.expiresAt", ">", now);
      // A named grant is the app's own credential: it outlives the browser
      // session that approved it.
      if (typeof grantId === "string") return active.on("grant.authorizationCodeId", "=", grantId);
      return active.on((eb) => {
        // Only the approving session can name a grant without a name of its own. Refuse
        // ambiguous credentials after explicit sign-out even if another grant is still live.
        const bound = eb.and([
          eb("grant.sessionId", "=", eb.ref("session.id")),
          eb.not(
            eb.exists(
              eb
                .selectFrom("oauthRefreshToken as ended")
                .select("ended.id")
                .whereRef("ended.sessionId", "=", "session.id")
                .whereRef("ended.clientId", "=", "client.clientId")
                .where("ended.rotatedAt", "is", null)
                .where("ended.revoked", ">=", new Date((issuedAt ?? 0) * 1_000)),
            ),
          ),
        ]);
        // Temporary rolling-deploy compatibility: pre-upgrade JWTs lack `grant_id` and
        // expire after 5 minutes; remove once all Control Plane instances mint `grant_id`.
        if (grantId !== null) return bound;
        // A grant from before 1.7 has no name (`grant_id: null`). Once its approving session
        // ends, the database names it after both (`auth_sessions_name_legacy_app_grants`),
        // so a token minted before the browser signed out keeps working, as a named grant's
        // does.
        const unnamed = eb.and([bound, eb("grant.authorizationCodeId", "is", null)]);
        return clientId && sessionId
          ? eb.or([
              unnamed,
              eb("grant.authorizationCodeId", "=", legacyGrantName(clientId, sessionId)),
            ])
          : unnamed;
      });
    })
    .select([
      "session.id as sessionId",
      "session.signInProvider",
      "client.clientId",
      "client.disabled",
      "client.metadata",
      "client.referenceId",
      "grant.id as activeGrant",
      "grant.authorizationCodeId as grantName",
      "grant.authTime",
    ])
    .where("account.id", "=", accountId)
    .where("account.cloudStopped", "=", false)
    .orderBy("grant.createdAt", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!session || (clientId && !session.clientId)) {
    throw new ControlPlaneError("unauthorized", "Account token session is invalid");
  }
  const browserApp = isBrowserAppReference(session.referenceId);
  let application: NativeOAuthApplication | null = null;
  const native = browserApp || isOfficialNativeReference(session.referenceId);
  if (native) {
    const durable = NativeOAuthRegistrationMetadataSchema.safeParse(session.metadata);
    const notBefore = durable.success ? durable.data.credentialsNotBefore : undefined;
    application = durable.success ? durable.data.application : null;
    if (
      session.disabled ||
      issuedAt === null ||
      // `iat` is second-granular, so a token minted in the same second as
      // the retirement cannot be placed on either side of the line. It is
      // refused rather than honoured.
      (notBefore !== undefined && issuedAt <= Math.floor(new Date(notBefore).getTime() / 1_000))
    ) {
      throw new ControlPlaneError("unauthorized", "Account token client is no longer registered");
    }
  }
  if (native && !session.activeGrant) {
    throw new ControlPlaneError("unauthorized", "Account token grant is invalid");
  }
  // Follow the verified grant through refresh rotation. An unnamed pre-1.7 grant
  // takes this same name in the database when its approving session ends.
  const grantName =
    session.grantName ??
    (session.clientId && session.sessionId
      ? legacyGrantName(session.clientId, session.sessionId)
      : null);
  if (native && !grantName)
    throw new ControlPlaneError("unauthorized", "Account token grant is invalid");
  // Every other token is only as good as the browser session it was issued to.
  if (!session.sessionId && !native) {
    throw new ControlPlaneError("unauthorized", "Account token session is invalid");
  }
  return { application, browserApp, grantName, native, session };
}

/**
 * Asks again whether the caller is still signed in, in the transaction of a route that waited for
 * somebody else after `authenticate`, and holds the row that says so until it commits. A sign-out
 * either came first, and this refuses, or it waits and is answered after the commit: nothing a
 * route does for a person appears once they were told they are signed out.
 *
 * Call it before the writes and after them. By the order of locks a browser's session is held
 * before the rows a route writes, and an app's own grant only after them.
 */
export async function holdSignIn(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  principal: Pick<AccountPrincipal, "credential">,
  writes: "ahead" | "done",
): Promise<void> {
  for (;;) {
    const { native, session } = await requireSignIn(transaction, principal.credential);
    if (native !== (writes === "done")) return;
    const held = native
      ? await transaction
          .selectFrom("oauthRefreshToken")
          .select("id")
          .where("id", "=", session.activeGrant!)
          .where("revoked", "is", null)
          .forShare()
          .executeTakeFirst()
      : await transaction
          .selectFrom("authSessions")
          .select("id")
          .where("id", "=", session.sessionId!)
          .forShare()
          .executeTakeFirst();
    // Gone while this waited for it: ended, or renewed under another row. Ask again which.
    if (held) return;
  }
}

/**
 * The name an app's grant from before 1.7 takes when the browser session that approved it ends:
 * the trigger migration 0072 adds names it so, in the database, as the session row goes.
 */
export function legacyGrantName(clientId: string, sessionId: string): string {
  return `legacy:${clientId}:${sessionId}`;
}

export function isRecentAccountAuthentication(value: Date | null | undefined, now = Date.now()) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return false;
  const authenticationTime = value.getTime();
  return (
    authenticationTime <= now + maximumAuthenticationClockSkewMilliseconds &&
    authenticationTime >= now - freshAccountSessionMilliseconds
  );
}

function internalAuthId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

/** Policy documents use the Account JWKS without the JWT plugin's automatic token expiry. */
export async function signAccountDocument(
  auth: ControlPlaneAuth,
  document: JWTPayload,
  options?: { readonly typ?: string },
): Promise<string> {
  return (await createAccountDocumentSigner(auth))(document, options);
}

/** Resolves the Account JWKS key before returning a signer that needs no database access. */
export async function createAccountDocumentSigner(auth: ControlPlaneAuth) {
  const context = { context: await auth.$context } as Parameters<typeof resolveSigningKey>[0];
  const key = await resolveSigningKey(context, { jwks: accountJwks, schema: accountJwksSchema });
  if (!key) throw new ControlPlaneError("unavailable", "The Account signing key is unavailable");
  return (document: JWTPayload, options?: { readonly typ?: string }): Promise<string> =>
    new SignJWT(document)
      .setProtectedHeader({
        alg: key.alg,
        kid: key.kid,
        ...(options?.typ ? { typ: options.typ } : {}),
      })
      .sign(key.privateKey);
}
