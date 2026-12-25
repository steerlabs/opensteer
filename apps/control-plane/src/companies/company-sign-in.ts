import { queueAfterTransactionHook } from "@better-auth/core/context";
import { getOAuthProviderState } from "@better-auth/oauth-provider";
import {
  sso,
  type SSOUserResolution,
  type SSOUserResolutionContext,
  type SSOUserResolutionInput,
} from "@better-auth/sso";
import { IdentityEmailSchema } from "@opensteer/core";
import type { BetterAuthPlugin } from "better-auth";
import {
  addOAuthServerContext,
  createAuthMiddleware,
  getOAuthState,
  getSessionFromCtx,
} from "better-auth/api";
import { isRecentAccountAuthentication } from "../auth/auth.js";
import type { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";

/** Where a company's provider sends the browser back: one address per company. */
export const companyCallbackPath = "/sso/callback/";

/**
 * Why a company sign-in ended without signing anyone in. The Account's failed sign-in page has
 * words for each (`companySignInFailedBody`).
 */
export const companySignInErrors = {
  /** An Account with this email exists. It is never linked by email: its owner connects it. */
  accountExists: "company_account_exists",
  /** Google or Apple named an Account that signs in with its company. */
  companyAccount: "company_account",
  /** The provider did not vouch for a person of this company. */
  refused: "company_refused",
} as const;

/**
 * What went wrong at a provider, for the log: its plain words, up to 64 characters. Emails, links,
 * quoted values and identifiers are left out.
 */
export function shortReason(text: string): string {
  return text
    .split(/\s+/u)
    .map((word) => word.replace(/[.,:;!?]+$/u, ""))
    .filter((word) => /^(?:[a-z]+(?:[-_][a-z]+)*\d{0,8}|\d{3})$/iu.test(word))
    .join("_")
    .toLowerCase()
    .slice(0, 64);
}

export interface CompanyOidcConfig {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly issuer: string;
  readonly jwksEndpoint: string;
  readonly tokenEndpoint: string;
  readonly tokenEndpointAuthentication: "client_secret_basic" | "client_secret_post";
  readonly userInfoEndpoint?: string;
}

/** The stored form of a company's configuration: its client secret sealed for this one client. */
export function sealOidcConfig(
  secrets: CloudComputerSecretCipher,
  config: CompanyOidcConfig,
): string {
  return JSON.stringify({
    ...config,
    clientSecret: secrets.seal(secretContext(config), 1, config.clientSecret),
    pkce: true,
    scopes: ["openid", "email", "profile"],
  });
}

export function openOidcConfig(
  secrets: CloudComputerSecretCipher,
  stored: string,
): CompanyOidcConfig {
  const config = JSON.parse(stored) as CompanyOidcConfig;
  return { ...config, clientSecret: secrets.open(secretContext(config), 1, config.clientSecret) };
}

function secretContext(config: Pick<CompanyOidcConfig, "clientId" | "issuer">): string {
  return `company-sign-in:${config.issuer}:${config.clientId}`;
}

/** The directory of an Entra issuer. Its tokens name it as `tid`, and never say `email_verified`. */
export function entraTenant(issuer: string): string | undefined {
  return /^https:\/\/login\.(?:microsoftonline\.(?:com|us)|partner\.microsoftonline\.cn)\/([0-9a-f-]{36})\/v2\.0$/u.exec(
    issuer,
  )?.[1];
}

const googleIssuer = "https://accounts.google.com";

type Claims = Readonly<Record<string, unknown>>;

/**
 * The email a company's provider vouches for, and every domain the company must have proven for
 * it to count; null when it doesn't vouch for a member of the company. The plugin has verified the
 * ID token's signature, issuer and audience, and that the profile is about the same subject.
 */
export function companyPerson(
  issuer: string,
  person: { readonly email: string; readonly idToken: Claims; readonly profile: Claims },
): { readonly email: string; readonly domains: readonly string[] } | null {
  // Plain ASCII, exactly as given: a look-alike letter is refused, never folded into another's.
  if (IdentityEmailSchema.safeParse(person.email).data !== person.email) return null;
  const email = person.email.toLowerCase();
  const domains = [emailDomain(email)];
  const { idToken } = person;

  const verified = [idToken.email_verified, person.profile.email_verified].filter(
    (value) => value !== undefined,
  );
  if (verified.some((value) => value !== true && value !== "true")) return null;

  const tenant = entraTenant(issuer);
  if (tenant) {
    // A guest's own directory is another one (`idp`), and `acct` says so where it is configured.
    if (idToken.tid !== tenant) return null;
    if (idToken.idp !== undefined && !String(idToken.idp).includes(tenant)) return null;
    if (idToken.acct !== undefined && Number(idToken.acct) !== 0) return null;
  } else if (verified.length === 0) return null;

  // Anyone can make a private Google account with a work address. Only a member of the company's
  // own Google Workspace has `hd`.
  if (issuer === googleIssuer) {
    if (typeof idToken.hd !== "string") return null;
    domains.push(idToken.hd.toLowerCase());
  }
  return { email, domains: [...new Set(domains)] };
}

export function emailDomain(email: string): string {
  return /@([^@]+)$/u.exec(email)?.[1] ?? "";
}

/** Stands before the operator's short name in a company's `id`. */
export const companyIdPrefix = "company.";

export interface CompanySignInOptions {
  /** Opens the companies' client secrets. */
  readonly secrets: CloudComputerSecretCipher;
  /** Tells the operator's log that an email they allowed was used, once the sign-in is done. */
  readonly onAllowanceUsed?: (used: {
    readonly company: string;
    readonly accountId: string;
  }) => void;
}

/** Whether the operator allows this company's provider to open this Account now. */
async function isAllowed(
  database: SSOUserResolutionContext["database"],
  account: { readonly id: string; readonly companyId: string | null },
  companyId: string,
): Promise<boolean> {
  if (account.companyId && account.companyId !== companyId) return false;
  const allowance = await database.findOne<{ expiresAt: Date; usedAt: Date | null }>({
    model: "companyAllowance",
    where: [
      { field: "id", value: account.id },
      { field: "companyId", value: companyId },
    ],
  });
  return allowance !== null && !allowance.usedAt && allowance.expiresAt > new Date();
}

/**
 * Whose Account a verified company sign-in opens. The plugin asks inside the sign-in's own
 * transaction, with the company's row locked, so a company removed or changed meanwhile signs
 * nobody in.
 *
 * It opens the Account bound to this provider and subject, or makes a new one. An Account that
 * merely has the same email is never touched, with two exceptions, each once: its owner signed in
 * to it the old way a moment ago in this browser and pressed Connect, or the operator allowed it.
 */
async function resolveCompanyPerson(
  input: SSOUserResolutionInput,
  database: SSOUserResolutionContext["database"],
  onAllowanceUsed: CompanySignInOptions["onAllowanceUsed"],
): Promise<SSOUserResolution> {
  /** `why` is one word for the operator's log; the person reads the page for `code`. */
  const refuse = (why: string, code: string = companySignInErrors.refused) =>
    ({ action: "reject", code, message: why }) as const;
  if (input.protocol !== "oidc") return refuse("protocol");
  const { providerId } = input;
  const company = await database.findOne<{ issuer: string }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: providerId }],
  });
  const person =
    company &&
    companyPerson(company.issuer, {
      email: input.providerUser.email,
      idToken: input.verifiedIdTokenClaims,
      profile: input.providerClaims,
    });
  if (!person) return refuse("not_vouched_for");
  for (const domain of person.domains) {
    const claimed = await database.findOne<{ provenAt: Date | null }>({
      model: "companyDomain",
      where: [
        { field: "id", value: domain },
        { field: "companyId", value: providerId },
      ],
    });
    if (!claimed?.provenAt) return refuse("domain_not_proven");
  }

  const account = await database.findOne<{ id: string; companyId: string | null }>({
    model: "user",
    where: [{ field: "email", value: person.email }],
  });
  const binding = [
    { field: "providerId", value: providerId },
    { field: "accountId", value: input.accountKey.accountId },
  ];
  const bound = await database.findOne<{ userId: string }>({ model: "account", where: binding });
  if (bound) {
    // The Account's email follows the provider's, unless another Account has it.
    if (!account) {
      // The plugin writes the bound row after this: held first, it keeps the order of locks.
      await database.update({
        model: "account",
        where: binding,
        update: { providerId },
      });
      await database.update({
        model: "user",
        where: [{ field: "id", value: bound.userId }],
        update: { email: person.email },
      });
    }
    return { action: "continue" };
  }
  const link = async (accountId: string) => {
    await database.update({
      model: "user",
      where: [{ field: "id", value: accountId }],
      update: { companyId: providerId },
    });
    return { action: "link", userId: accountId, profile: "preserve" } as const;
  };
  if (account && (await isAllowed(database, account, providerId))) {
    // One subject of a company opens an Account: whoever it was before no longer does.
    await database.deleteMany({
      model: "account",
      where: [
        { field: "userId", value: account.id },
        { field: "providerId", value: providerId },
      ],
    });
    const linked = await link(account.id);
    await database.update({
      model: "companyAllowance",
      where: [{ field: "id", value: account.id }],
      update: { usedAt: new Date() },
    });
    const used = { company: providerId.slice(companyIdPrefix.length), accountId: account.id };
    await queueAfterTransactionHook(async () => onAllowanceUsed?.(used));
    return linked;
  }
  // It already signs in with a company, as somebody this provider doesn't know: whoever had the
  // address before, or a person the company's IT made anew. Only the operator can allow that.
  if (account?.companyId) return refuse("address_taken");
  const connecting = (await getOAuthState())?.serverContext?.connectSession;
  if (!connecting)
    return account
      ? refuse("account_exists", companySignInErrors.accountExists)
      : { action: "continue" };

  const session = await database.findOne<{ userId: string; createdAt: Date; expiresAt: Date }>({
    model: "session",
    where: [{ field: "id", value: String(connecting) }],
  });
  if (
    !account ||
    session?.userId !== account.id ||
    session.expiresAt <= new Date() ||
    !isRecentAccountAuthentication(session.createdAt)
  )
    return refuse("connect_lapsed");
  return link(account.id);
}

/**
 * Company sign-in for the Account: Better Auth's SSO plugin over the `companies` table, and what
 * it needs beside it. Goes after `oauthProvider`, whose reading of the app's request it carries.
 */
export function companySignIn({
  onAllowanceUsed,
  secrets,
}: CompanySignInOptions): BetterAuthPlugin[] {
  const text = { type: "string", required: true } as const;
  return [
    {
      ...sso({
        // Companies are registered by the operator command alone.
        providersLimit: 0,
        resolveUser: (input, { database }) =>
          resolveCompanyPerson(input, database, onAllowanceUsed),
      }),
      // The plugin's provider is a row of `companies`, without the plugin's columns for what this
      // Account doesn't do: SAML, providers that people own, and domains in one text. Better Auth
      // compares this with the database before its first request.
      schema: {
        ssoProvider: {
          modelName: "companies",
          fields: {
            providerId: { ...text, fieldName: "id" },
            name: text,
            issuer: text,
            oidcConfig: {
              ...text,
              // The one place a sign-in opens the client secret.
              transform: {
                output: (stored) => JSON.stringify(openOidcConfig(secrets, String(stored))),
              },
            },
          },
        },
      },
    },
    {
      id: "company-sign-in",
      schema: {
        companyDomain: {
          modelName: "companyDomains",
          fields: {
            companyId: text,
            token: text,
            provenAt: { type: "date", required: false },
          },
        },
        companyAllowance: {
          modelName: "companyAllowances",
          fields: {
            companyId: text,
            expiresAt: { type: "date", required: true },
            usedAt: { type: "date", required: false },
          },
        },
      },
      hooks: {
        before: [
          {
            matcher: (context) => context.path === "/sign-in/sso",
            handler: createAuthMiddleware(async (context) => {
              // `oauthProvider` carries an app's request through `/sign-in/social` alone; these are
              // its own names for it, which its hook reads back when the browser returns.
              const request = await getOAuthProviderState();
              const connecting = (context.body as { connect?: unknown }).connect
                ? await getSessionFromCtx(context)
                : null;
              await addOAuthServerContext({
                ...(request ? { query: request.query } : {}),
                ...(request?.signedQueryIssuedAt
                  ? { signedQueryIssuedAtMs: request.signedQueryIssuedAt.getTime() }
                  : {}),
                ...(connecting ? { connectSession: connecting.session.id } : {}),
              });
            }),
          },
        ],
      },
    },
  ];
}
