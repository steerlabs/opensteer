import { discoverOIDCConfig, DiscoveryError } from "@better-auth/sso";
import { foldEmail } from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { randomBytes } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import { z } from "zod";
import { controlPlaneAuthPath } from "../auth/auth.js";
import type { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { endAccountSessions } from "../database/store.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  companyCallbackPath,
  companyIdPrefix as idPrefix,
  emailDomain,
  entraTenant,
  openOidcConfig,
  sealOidcConfig,
  type CompanyOidcConfig,
} from "./company-sign-in.js";
import {
  discoveryAddress,
  providerAddresses,
  unreachableProvider,
  type ProviderAddress,
} from "./provider-addresses.js";

type Database = Kysely<ControlPlaneDatabaseSchema>;

const DomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u, "Not an email domain");

const shape = {
  name: z.string().trim().min(1).max(80),
  domains: z.array(DomainSchema).min(1).max(50),
  clientSecret: z.string().min(1).max(256),
};
const AddCompanySchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u, "Use a short name such as acme"),
  ...shape,
  issuer: z.url({ protocol: /^https$/u }),
  clientId: z.string().min(1).max(256),
});
/**
 * What says who the company's people are never changes in place: each of them is bound to the
 * issuer's subject, and Entra gives every client other subjects.
 */
const ChangeCompanySchema = z.strictObject(shape).partial();

/** One company as the operator sees it, with what its IT team must set up. */
interface CompanyView {
  readonly id: string;
  readonly name: string;
  readonly issuer: string;
  readonly clientId: string;
  /** The redirect address the company registers at its provider. */
  readonly callbackUrl: string;
  /** Accounts that sign in with this company. */
  readonly people: number;
  /** The last one of each Account; used, lapsed or still open. */
  readonly allowed: readonly CompanyAllowance[];
  readonly domains: readonly {
    readonly domain: string;
    readonly provenAt: Date | null;
    readonly record: { readonly type: "TXT"; readonly name: string; readonly value: string };
  }[];
}

/** One email the operator let a company's provider open once. */
interface CompanyAllowance {
  readonly email: string;
  readonly until: Date;
  readonly usedAt: Date | null;
}
const allowanceMilliseconds = 7 * 24 * 60 * 60 * 1_000;

/** `changed`: while DNS was asked, somebody else checked or changed the domain. That one counts. */
type DomainCheck = "proven" | "not-found" | "no-answer" | "changed";
interface CompanyCheck {
  readonly id: string;
  /** `reachable`, or which address of the provider the Account can't use and why. */
  readonly provider: string;
  readonly domains: readonly { readonly domain: string; readonly result: DomainCheck }[];
}

/** What a `check` fails with: a sentence for each provider and domain that signs nobody in. */
export function checkProblems(checked: readonly CompanyCheck[]): string[] {
  return checked.flatMap(({ id, provider, domains }) =>
    [
      ...(provider === "reachable" ? [] : [provider]),
      ...domains
        .filter(({ result }) => result === "not-found")
        .map(({ domain }) => `${domain} has no proof and signs nobody in`),
    ].map((problem) => `Company ${id}: ${problem}`),
  );
}

/** Companies and their proven domains: the operator's command writes them, sign-in reads them. */
export class CompanyStore {
  readonly #database: Database;
  readonly #publicOrigin: URL;
  readonly #secrets: CloudComputerSecretCipher;
  readonly #txt: (name: string) => Promise<readonly (readonly string[])[]>;

  constructor(
    database: Database,
    options: {
      readonly publicOrigin: URL;
      readonly secrets: CloudComputerSecretCipher;
      readonly resolveTxt?: (name: string) => Promise<readonly (readonly string[])[]>;
    },
  ) {
    this.#database = database;
    this.#publicOrigin = options.publicOrigin;
    this.#secrets = options.secrets;
    this.#txt = options.resolveTxt ?? resolveTxt;
  }

  /** The company that proved this email's domain. */
  async forEmail(email: string): Promise<{ readonly id: string; readonly name: string } | null> {
    const row = await this.#database
      .selectFrom("companyDomains as domain")
      .innerJoin("companies as company", "company.id", "domain.companyId")
      .select(["company.id", "company.name"])
      .where("domain.id", "=", emailDomain(email))
      .where("domain.provenAt", "is not", null)
      .executeTakeFirst();
    return row ?? null;
  }

  async list(): Promise<readonly CompanyView[]> {
    const [companies, domains, allowances, people] = await Promise.all([
      this.#database.selectFrom("companies").selectAll().orderBy("id").execute(),
      this.#database.selectFrom("companyDomains").selectAll().orderBy("id").execute(),
      this.#database
        .selectFrom("companyAllowances as allowance")
        .innerJoin("users as account", "account.id", "allowance.id")
        .select([
          "allowance.companyId",
          "allowance.expiresAt as until",
          "allowance.usedAt",
          "account.email",
        ])
        .orderBy("account.email")
        .execute(),
      this.#database
        .selectFrom("users")
        .select(["companyId", (eb) => eb.fn.countAll<string>().as("count")])
        .where("companyId", "is not", null)
        .groupBy("companyId")
        .execute(),
    ]);
    return companies.map((company) => ({
      id: company.id.slice(idPrefix.length),
      name: company.name,
      issuer: company.issuer,
      clientId: openOidcConfig(this.#secrets, company.oidcConfig).clientId,
      callbackUrl: new URL(
        `${controlPlaneAuthPath}${companyCallbackPath}${company.id}`,
        this.#publicOrigin,
      ).toString(),
      people: Number(people.find((row) => row.companyId === company.id)?.count ?? 0),
      allowed: allowances
        .filter((row) => row.companyId === company.id)
        .map(({ email, until, usedAt }) => ({ email, until, usedAt })),
      domains: domains
        .filter((row) => row.companyId === company.id)
        .map((row) => ({
          domain: row.id,
          provenAt: row.provenAt,
          record: { type: "TXT", name: recordName(row.id), value: recordValue(row.token) },
        })),
    }));
  }

  /** Registers a company after reading its provider's own addresses. Its domains start unproven. */
  async add(input: unknown): Promise<CompanyView> {
    const company = parse(AddCompanySchema, input);
    const id = idPrefix + company.id;
    const config = await discover(company);
    await this.#database.transaction().execute(async (transaction) => {
      const added = await transaction
        .insertInto("companies")
        .values({
          id,
          name: company.name,
          issuer: config.issuer,
          oidcConfig: sealOidcConfig(this.#secrets, config),
        })
        .onConflict((conflict) => conflict.column("id").doNothing())
        .executeTakeFirst();
      if (added.numInsertedOrUpdatedRows !== 1n)
        throw new ControlPlaneError("conflict", `Company ${company.id} already exists`);
      await setDomains(transaction, id, company.domains);
    });
    return this.#view(company.id);
  }

  /**
   * `domains` is the whole new list; a domain that stays keeps its proof. The provider's addresses
   * are read again, for one that moved them.
   */
  async change(key: string, input: unknown): Promise<CompanyView> {
    const change = parse(ChangeCompanySchema, input);
    const id = idPrefix + key;
    const stored = await this.#storedConfig(id);
    if (!stored) throw notFound(key);
    const config = await discover({
      ...openOidcConfig(this.#secrets, stored),
      ...(change.clientSecret ? { clientSecret: change.clientSecret } : {}),
    });
    await this.#database.transaction().execute(async (transaction) => {
      if (!(await lockCompany(transaction, id))) throw notFound(key);
      const changed = await transaction
        .updateTable("companies")
        .set({
          ...(change.name ? { name: change.name } : {}),
          oidcConfig: sealOidcConfig(this.#secrets, config),
          updatedAt: new Date(),
        })
        .where("id", "=", id)
        // Another change while the provider was asked may have brought a newer client secret.
        .where("oidcConfig", "=", stored)
        .executeTakeFirst();
      if (changed.numUpdatedRows !== 1n)
        throw new ControlPlaneError(
          "conflict",
          `Company ${key} was changed meanwhile. Run this again.`,
        );
      const domain = await transaction
        .selectFrom("companyDomains")
        .select("id")
        .where("companyId", "=", id)
        .executeTakeFirst();
      // `remove` took them first. With new ones somebody could get in until it is done.
      if (!domain)
        throw new ControlPlaneError(
          "conflict",
          `Company ${key} is being removed. Run remove again to finish that.`,
        );
      if (change.domains) await setDomains(transaction, id, change.domains);
    });
    return this.#view(key);
  }

  /**
   * Asks DNS for the TXT record of every domain, or of one company's, and whether the Account can
   * still use the provider. A record that is gone takes the proof with it; a name server that
   * doesn't answer changes nothing.
   */
  async check(key?: string): Promise<readonly CompanyCheck[]> {
    const companies = key === undefined ? await this.list() : [await this.#view(key)];
    return Promise.all(
      companies.map(async ({ id, domains }) => {
        const stored = await this.#storedConfig(idPrefix + id);
        const problem =
          stored &&
          (await unreachableProvider(providerAddresses(openOidcConfig(this.#secrets, stored))));
        return { id, provider: problem ?? "reachable", domains: await this.#prove(domains) };
      }),
    );
  }

  #prove(domains: CompanyView["domains"]): Promise<CompanyCheck["domains"]> {
    return Promise.all(
      domains.map(async ({ domain, provenAt, record }) => {
        const result = await this.#look(record);
        if (result === "no-answer") return { domain, result };
        const written = await this.#database
          .updateTable("companyDomains")
          .set({ provenAt: result === "proven" ? (provenAt ?? new Date()) : null })
          .where("id", "=", domain)
          // The record that was looked for: the domain may have changed hands meanwhile.
          .where("token", "=", record.value.slice(recordPrefix.length))
          .where("provenAt", provenAt ? "=" : "is", provenAt)
          .executeTakeFirst();
        return { domain, result: written.numUpdatedRows === 1n ? result : "changed" };
      }),
    );
  }

  /**
   * Lets the company's provider open the Account with this email once, for whichever subject it
   * next vouches for: IT made the person anew, or the company changed its provider. Only an
   * Account that signs in with this company, or did with one since removed that had proven the
   * same domain. The company's subject so far loses it and everybody is signed out of it first, so
   * nobody who had it open stays beside whoever opens it next. `otherSignIns` are the ways into it
   * that this leaves.
   */
  async allow(
    key: string,
    typed: string,
  ): Promise<CompanyAllowance & { readonly otherSignIns: readonly string[] }> {
    const id = idPrefix + key;
    const email = foldEmail(typed);
    const domain = emailDomain(email);
    return this.#database.transaction().execute(async (transaction) => {
      const company = await lockCompany(transaction, id);
      if (!company) throw notFound(key);
      const proven = await transaction
        .selectFrom("companyDomains")
        .select("id")
        .where("id", "=", domain)
        .where("companyId", "=", id)
        .where("provenAt", "is not", null)
        .executeTakeFirst();
      if (!proven)
        throw new ControlPlaneError(
          "bad_request",
          `${domain || email} is not a proven domain of company ${key}`,
        );
      // Before the Account is held: the order of locks.
      await transaction
        .deleteFrom("authAccounts")
        .where("providerId", "=", id)
        .where(
          "userId",
          "in",
          transaction.selectFrom("users").select("id").where("email", "=", email),
        )
        .execute();
      const account = await transaction
        .selectFrom("users")
        .select(["id", "companyId", "formerCompanyDomain"])
        .where("email", "=", email)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!account) throw new ControlPlaneError("not_found", `No Account has the email ${email}`);
      if (account.companyId ? account.companyId !== id : account.formerCompanyDomain !== domain)
        throw new ControlPlaneError(
          "conflict",
          `The Account ${email} does not belong to company ${key}. Its owner signs in to it and connects the company.`,
        );
      const allowance = {
        companyId: id,
        expiresAt: new Date(Date.now() + allowanceMilliseconds),
        usedAt: null,
      };
      await transaction
        .insertInto("companyAllowances")
        .values({ id: account.id, ...allowance })
        .onConflict((conflict) => conflict.column("id").doUpdateSet(allowance))
        .execute();
      await endAccountSessions(transaction, account.id);
      const others = await transaction
        .selectFrom("authAccounts")
        .select("providerId")
        .where("userId", "=", account.id)
        .where("providerId", "!=", id)
        .orderBy("providerId")
        .execute();
      return {
        email,
        until: allowance.expiresAt,
        usedAt: null,
        otherSignIns: others.map(({ providerId }) => providerId),
      };
    });
  }

  /**
   * Ends a company's sign-in: everybody who used it is signed out everywhere, and no Account is
   * bound to it any more. The Accounts and what they own stay; their owners sign in another way.
   *
   * The company loses its bindings and domains first, so nobody of it gets in from then on. Its
   * people follow one by one, each in a transaction of their own: a large company never holds
   * everybody's rows, and the connections of their apps, at once. Until the last one is signed out
   * the company stays, unchanged, and running this again goes on with whoever is left. A run that
   * another one overtook leaves a company alone that was added again under the same ID since.
   */
  async remove(key: string): Promise<{ readonly removed: string; readonly signedOut: number }> {
    const id = idPrefix + key;
    const { people, registered } = await this.#database
      .transaction()
      .execute(async (transaction) => {
        const company = await lockCompany(transaction, id);
        if (!company) throw notFound(key);
        const domains = await deleteDomains(transaction, id);
        await transaction
          .selectFrom("authAccounts")
          .select("id")
          .where("providerId", "=", id)
          .orderBy("id")
          // FOR UPDATE: in id order, before they are deleted.
          .forUpdate()
          .execute();
        await transaction.deleteFrom("authAccounts").where("providerId", "=", id).execute();
        const bound = await transaction
          .selectFrom("users")
          .select("id")
          .where("companyId", "=", id)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        // What `allow` needs to know once the company is gone. No domains: an earlier run took them.
        if (domains.length > 0) {
          const proven = domains.filter(({ provenAt }) => provenAt).map((domain) => domain.id);
          await transaction
            .updateTable("users")
            .set({
              formerCompanyDomain: sql<string | null>`(
              select domain from unnest(${proven}::text[]) as domain
                where domain = split_part(users.email, '@', 2)
            )`,
            })
            .where("companyId", "=", id)
            .execute();
        }
        return { people: bound, registered: company.oidcConfig };
      });
    let signedOut = 0;
    for (const person of people)
      await this.#database.transaction().execute(async (transaction) => {
        if ((await lockCompany(transaction, id))?.oidcConfig !== registered) return;
        const left = await transaction
          .updateTable("users")
          .set({ companyId: null })
          .where("id", "=", person.id)
          .where("companyId", "=", id)
          .returning("id")
          .executeTakeFirst();
        // Whoever deleted their Account meanwhile is signed out already.
        if (!left) return;
        await endAccountSessions(transaction, left.id);
        signedOut += 1;
      });
    await this.#database
      .deleteFrom("companies")
      .where("id", "=", id)
      .where("oidcConfig", "=", registered)
      .execute();
    return { removed: key, signedOut };
  }

  async #storedConfig(id: string): Promise<string | null> {
    const row = await this.#database
      .selectFrom("companies")
      .select("oidcConfig")
      .where("id", "=", id)
      .executeTakeFirst();
    return row?.oidcConfig ?? null;
  }

  async #view(key: string): Promise<CompanyView> {
    const company = (await this.list()).find(({ id }) => id === key);
    if (!company) throw notFound(key);
    return company;
  }

  async #look(record: { readonly name: string; readonly value: string }): Promise<DomainCheck> {
    try {
      const found = await this.#txt(record.name);
      return found.some((parts) => parts.join("") === record.value) ? "proven" : "not-found";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOTFOUND" || code === "ENODATA" ? "not-found" : "no-answer";
    }
  }
}

const recordPrefix = "opensteer-domain=";
const recordName = (domain: string) => `_opensteer.${domain}`;
const recordValue = (token: string) => recordPrefix + token;

/**
 * A sign-in under way holds its company's row until it is done, and the next one waits here. The
 * sealed configuration is never the same for two companies, also not for one added again.
 */
function lockCompany(transaction: Transaction<ControlPlaneDatabaseSchema>, id: string) {
  return (
    transaction
      .selectFrom("companies")
      .select("oidcConfig")
      .where("id", "=", id)
      // FOR UPDATE: `remove` deletes this row.
      .forUpdate()
      .executeTakeFirst()
  );
}

/** Takes the company's domains away, but for `kept`. Answers which they were. */
async function deleteDomains(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  companyId: string,
  kept: readonly string[] = [],
) {
  const domains = await transaction
    .selectFrom("companyDomains")
    .select(["id", "provenAt"])
    .where("companyId", "=", companyId)
    .$if(kept.length > 0, (query) => query.where("id", "not in", kept))
    .orderBy("id")
    // FOR UPDATE: in id order, before they are deleted.
    .forUpdate()
    .execute();
  if (domains.length > 0)
    await transaction
      .deleteFrom("companyDomains")
      .where(
        "id",
        "in",
        domains.map(({ id }) => id),
      )
      .execute();
  return domains;
}

async function setDomains(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  companyId: string,
  domains: readonly string[],
): Promise<void> {
  await deleteDomains(transaction, companyId, domains);
  for (const domain of [...new Set(domains)].sort()) {
    const claimed = await transaction
      .insertInto("companyDomains")
      .values({ companyId, id: domain, token: randomBytes(24).toString("base64url") })
      .onConflict((conflict) => conflict.column("id").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (claimed) continue;
    const held = await transaction
      .selectFrom("companyDomains")
      .select("companyId")
      .where("id", "=", domain)
      .executeTakeFirstOrThrow();
    if (held.companyId !== companyId)
      throw new ControlPlaneError(
        "conflict",
        `${domain} belongs to company ${held.companyId.slice(idPrefix.length)}. Remove it there first.`,
      );
  }
}

/**
 * The provider's addresses, read once from its discovery document, which must name this very
 * issuer. Sign-ins use the stored ones, so none depends on fetching the document again. Refused
 * unless the Account can use every one of them.
 */
async function discover(
  company: Pick<CompanyOidcConfig, "clientId" | "clientSecret" | "issuer">,
): Promise<CompanyOidcConfig> {
  if (/microsoftonline|sts\.windows/u.test(company.issuer) && !entraTenant(company.issuer))
    throw new ControlPlaneError(
      "bad_request",
      "For Entra, the issuer is https://login.microsoftonline.com/<directory (tenant) ID>/v2.0",
    );
  await requireReachable([discoveryAddress(company.issuer)]);
  try {
    const found = await discoverOIDCConfig({
      issuer: company.issuer,
      // Where they lead is asked here, before and after: the plugin then doesn't ask itself.
      isTrustedOrigin: (url) => new URL(url).protocol === "https:",
    });
    if (found.tokenEndpointAuthentication === "private_key_jwt")
      throw new ControlPlaneError("bad_request", "The provider accepts no client secret");
    const config: CompanyOidcConfig = {
      authorizationEndpoint: found.authorizationEndpoint,
      clientId: company.clientId,
      clientSecret: company.clientSecret,
      issuer: found.issuer,
      jwksEndpoint: found.jwksEndpoint,
      tokenEndpoint: found.tokenEndpoint,
      tokenEndpointAuthentication: found.tokenEndpointAuthentication ?? "client_secret_basic",
      ...(found.userInfoEndpoint ? { userInfoEndpoint: found.userInfoEndpoint } : {}),
    };
    await requireReachable(providerAddresses(config));
    return config;
  } catch (error) {
    if (error instanceof DiscoveryError) throw new ControlPlaneError("bad_request", error.message);
    throw error;
  }
}

async function requireReachable(addresses: readonly ProviderAddress[]): Promise<void> {
  const problem = await unreachableProvider(addresses);
  if (problem) throw new ControlPlaneError("bad_request", problem);
}

function parse<Schema extends z.ZodType>(schema: Schema, input: unknown): z.infer<Schema> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new ControlPlaneError(
    "bad_request",
    `Company ${issue?.path.join(".") || "file"}: ${issue?.message ?? "is invalid"}`,
  );
}

function notFound(key: string): ControlPlaneError {
  return new ControlPlaneError("not_found", `Company ${key} was not found`);
}
