import {
  companyPolicy,
  type AccountWithheld,
  type CompanyPolicy,
  type CompanyRules,
  type ExecutionPreferences,
} from "@opensteer/core";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

/** What a company has in force on this Home, as one value: all of it changes together or not at all. */
export interface CompanyInForce {
  /**
   * Null when the company gives nothing now: it ended, or it has sent no rules yet. Whatever it
   * gave before is taken back then, but never while this is `suspended`.
   */
  readonly rules: CompanyRules | null;
  /** The rules' limits. Null with the rules. */
  readonly policy: CompanyPolicy | null;
  /** By the name the rules use. One a rule names may be missing. */
  readonly secrets: ReadonlyMap<string, string>;
  /**
   * The System folder cannot be used, and may be right again in a minute: nothing of the company's
   * runs, new work is held, and nothing is taken back, no data and no sign-in. `rules` are the
   * last good ones, or null when this Home started like this and cannot know them.
   */
  readonly suspended: boolean;
  /**
   * Why new work waits for the company, as a finished sentence, for any reason but an old answer.
   * The row says so too, but only from its commit on: whoever is refused by something above must
   * hear in the same moment that it waits (`homeWorkWaiting`), or gives its work up for good.
   */
  readonly held: string | null;
  /**
   * This Home answers nobody but to join its company, for the reason in `held`: the gate of a
   * locked computer. Nothing that answers for the Home may go on either: a plugin's page, its
   * webhooks, its servers on a computer.
   */
  readonly closed: boolean;
}

/** The value for a set of rules, with the policy they make. */
export function companyInForce(input: {
  readonly rules: CompanyRules | null;
  /** The company's name where its rules say none. */
  readonly name?: string | null;
  readonly secrets?: ReadonlyMap<string, string>;
  readonly suspended?: boolean;
  readonly held?: string | null;
  readonly closed?: boolean;
}): CompanyInForce {
  const { rules, name, secrets, suspended, held, closed } = input;
  return {
    rules,
    policy: rules && companyPolicy(rules, rules.name ?? name ?? "your company"),
    secrets: secrets ?? new Map(),
    suspended: suspended ?? false,
    held: held ?? null,
    closed: closed ?? false,
  };
}

/**
 * What another process of this Home needs to ask its stores the same questions, as JSON: the limits
 * and what the rules say of each plugin. Nothing else of the rules goes there, and no secret:
 * whoever asks for an AI account there hears an error, and never that there is no limit.
 */
export function companyElsewhere(current: CompanyInForce | null) {
  if (!current) return null;
  const { rules, policy, suspended, held, closed } = current;
  const plugins = [...(rules?.plugins ?? [])].map(
    ([key, { required, accounts }]) => [key, { required, accounts }] as const,
  );
  const limits = rules && { limits: rules.limits, plugins };
  return { name: policy?.by ?? null, rules: limits, suspended, held, closed };
}
export type CompanyElsewhere = ReturnType<typeof companyElsewhere>;
/** The same there, as its stores read it. */
export function companyFromElsewhere(sent: CompanyElsewhere): CompanyInForce | null {
  const rules = sent?.rules && { ...sent.rules, plugins: new Map(sent.rules.plugins) };
  return sent && companyInForce({ ...sent, rules: rules as CompanyRules | null });
}

/**
 * The one place a Home reads its company from. Every limit, account, plugin, skill and instruction
 * asks here, in memory, so a Home without a company pays nothing: no statement, no timer.
 *
 * Only `apps/host/src/company` writes it (`swap`), with what it stores: once at start, before
 * anything else runs, then with each change. Tests write it with `putCompanyInForce`. Everything
 * else reads, and hears of a change through `subscribe`.
 *
 * Whoever opens a database of its own says what is in force on it first, also that nothing is:
 * until then every question throws, because "no company" would lift every limit unseen.
 */
export class Company {
  #current: CompanyInForce | null | undefined;
  readonly #listeners = new Set<() => void>();

  /**
   * Null on a Home without a company: there is nothing to apply and nothing to take back. While a
   * company's things are still being taken back, this is a value whose `rules` are null and which
   * is not `suspended`.
   */
  get current(): CompanyInForce | null {
    if (this.#current === undefined)
      throw new Error("Nobody has said yet whether this Home belongs to a company");
    return this.#current;
  }

  /** What the company limits now; null for no limit at all. */
  get policy(): CompanyPolicy | null {
    return this.current?.policy ?? null;
  }

  /**
   * An AI account as `usable` asks about it, from its row's `provided_by`. One the rules do not
   * name any more has no models, so nothing runs on it while its row is still being removed; nor
   * has one they name without its key, nor any while the company is suspended.
   */
  account(providedBy: string | null): {
    readonly providedBy: string | null;
    readonly models: ReadonlySet<string> | null;
    readonly withheld?: AccountWithheld;
  } {
    if (providedBy === null) return personalAccount;
    const { rules, secrets, suspended } = this.current ?? {};
    if (suspended) return { providedBy, models: noModels, withheld: "suspended" };
    const account = rules?.accounts.get(providedBy);
    if (!account) return { providedBy, models: noModels, withheld: "taken-back" };
    if (account.secret === null) return { providedBy, models: noModels, withheld: "later" };
    // Rules and secrets are stored together: a missing one is meant, or a mistake, never late.
    if (!secrets?.has(account.secret)) return { providedBy, models: noModels, withheld: "no-key" };
    return { providedBy, models: account.modelIds };
  }

  set(next: CompanyInForce | null): void {
    this.swap(next)();
  }

  /**
   * Puts `next` in force and returns what tells the readers. The writer swaps before its commit,
   * while whoever claims work waits for the row, and tells after it: a reader that started its own
   * statements inside that transaction would wait for a connection the transaction holds.
   */
  swap(next: CompanyInForce | null): () => void {
    const changed = next !== (this.#current ?? null);
    this.#current = next;
    return () => {
      if (changed) for (const listener of this.#listeners) listener();
    };
  }

  /**
   * Told right after the change is stored and in force; start the work and return. It is not
   * called for what is in force already.
   */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

const personalAccount = Object.freeze({ providedBy: null, models: null });
const noModels: ReadonlySet<string> = new Set();

// A database and every transaction on it share one adapter.
const companies = new WeakMap<object, Company>();

/** The company of the Home whose database this is, the same one within its transactions. */
export function companyOf(database: Kysely<DatabaseSchema>): Company {
  const home = database.getExecutor().adapter;
  let company = companies.get(home);
  if (!company) companies.set(home, (company = new Company()));
  return company;
}
/** Where a process has many handles on it: they all ask `company`, so each hears what is new. */
export function shareCompany(database: Kysely<DatabaseSchema>, company: Company): void {
  companies.set(database.getExecutor().adapter, company);
}

/**
 * What the person chose, newest first, as a new task starts from it. While the company rules out
 * their own AI accounts its own come before those; what is stored keeps the order they chose in.
 */
export async function choicesWithinLimits(
  database: Kysely<DatabaseSchema>,
  preferences: ExecutionPreferences,
): Promise<ExecutionPreferences> {
  // One choice has no order.
  if (preferences.history.length < 2 || !companyOf(database).policy?.only.has("accounts"))
    return preferences;
  const given = await database
    .selectFrom("harnessInstances")
    .select("id")
    .where("providedBy", "is not", null)
    .execute();
  const theirs = new Set(given.map(({ id }) => id));
  const own = (choice: ExecutionPreferences["history"][number]) =>
    Number(!theirs.has(choice.harnessInstanceId));
  const history = preferences.history.toSorted((left, right) => own(left) - own(right));
  return { ...preferences, history };
}
