import type { CompanyRules } from "./company-rules.js";
import { OpensteerError } from "./errors.js";
import { modelAccessReason, type AllowedModels } from "./execution-preferences.js";
import { harnessDriverLabel } from "./harness-catalog.js";
import type { HarnessInstanceId } from "./ids.js";
import { threadAccessModeAtMost, type CompanyOnly, type ThreadAccessMode } from "./models.js";

/** What the company limits now, as every decision reads it. Null everywhere without a company. */
export interface CompanyPolicy {
  /** The company as a reason names it: "Not allowed by Acme." */
  readonly by: string;
  /** The most freedom an agent may have; null for no limit. */
  readonly access: ThreadAccessMode | null;
  /** The kinds of things of which only the company's own work here. */
  readonly only: ReadonlySet<CompanyOnly>;
}
/** Why a company's account runs nothing at all now. */
export type AccountWithheld = "later" | "no-key" | "suspended" | "taken-back";

export function companyPolicy(rules: Pick<CompanyRules, "limits">, by: string): CompanyPolicy {
  return { by, access: rules.limits.access, only: new Set(rules.limits.companyOnly) };
}

type Named = Pick<CompanyPolicy, "by"> | null;
/** A company whose name nobody has said. */
const unnamedCompany = "your company";
/** The company as a sentence begins with it. */
export function companyAsSubject(policy: Named): string {
  return !policy || policy.by === unnamedCompany ? "Your company" : policy.by;
}

/** The one sentence for anything the company's limits rule out. */
export function notAllowedBy({ by }: Pick<CompanyPolicy, "by">): string {
  return `Not allowed by ${by}${by.endsWith(".") ? "" : "."}`;
}

/**
 * Why no automation's program runs now. Below `auto` the company is promised that somebody is asked
 * before every command, and nobody is there to ask when a program runs by itself.
 */
export function programsHeld(policy: CompanyPolicy | null): string | null {
  if (!policy?.access || threadAccessModeAtMost("auto", policy.access)) return null;
  return `${companyAsSubject(policy)} wants you asked before every command, and an automation runs with nobody there to ask. So none runs here until that limit goes.`;
}

/** The same for what the company gave and took back, also once there is no company any more. */
export function noLongerProvidedBy(policy: Named, what: string): string {
  return `${companyAsSubject(policy)} no longer provides ${what}.`;
}

/** The same while the company's rules on this computer cannot be used, which may be over soon. */
export function whileSuspended(policy: Named, so: string): string {
  return `${companyAsSubject(policy)}'s settings on this computer can't be used right now, so ${so}.`;
}

/**
 * How a Home stands with its company, wherever new work waits or something is wrong: all a person
 * has to know, in one or two sentences, which every app shows as they are.
 */
export const companyHomeSays = {
  silent: (name: string) =>
    `${name} hasn't answered for too long, so new work waits. It goes on by itself when it answers, and you can still read your chats.`,
  ruleless: (name: string) =>
    `${name} has sent no rules yet, so new work waits. It goes on by itself when they are here, and you can still read your chats.`,
  unjoined: (name: string) =>
    `This computer belongs to ${name}. Sign in with your work account to join it, and new work goes on.`,
  /** On a computer that belongs to it, and on one that joined by choice. */
  stopped: (name: string) =>
    `${name} ended this computer's access, so your agents stopped. Your chats stay here. Ask them, or join again.`,
  ended: (name: string) =>
    `${name} ended this computer's access. What it provided is gone, and what is yours is still here.`,
  keepsAccount: (name: string) =>
    `This Opensteer belongs to ${name}, so it stays in the Opensteer account you joined with.`,
  /** `hours`: how long work still goes on; null without a limit. */
  forgotten: (name: string, hours: number | null) =>
    `${name} doesn't know this computer any more${
      hours === 0
        ? ", so new work waits. Join again, and it goes on."
        : `. Join again.${hours ? ` Work goes on for ${hours} more ${hours === 1 ? "hour" : "hours"}.` : ""}`
    }`,
  outdated: (name: string) =>
    `${name}'s newest rules can't be used here, so the ones before stay. Your company's IT can see why.`,
  /** The rest of its rules counts. */
  later: (name: string) =>
    `${name} has a rule that needs a newer Opensteer. Update Opensteer on this computer, and it counts here too.`,
  /** The same of rules an administrator put on the computer, which nobody read before. */
  unknown: (name: string, words: string) =>
    `This Opensteer doesn't know ${words} in ${name}'s rules. Check the spelling, or update Opensteer.`,
  /** Of the rules an administrator puts on a computer. */
  unusable: (why: string) =>
    `The rules on this computer can't be used, so new work waits until that is fixed. ${why}`,
  /** Nothing is known to be wrong with them, and they are looked at again in seconds. */
  passing: (why: string) => `New work waits a moment. ${why}`,
  replaced:
    "The rules on this computer are gone. New work waits a minute, in case new ones are on their way.",
} as const;

/** The refusal of what the company's rules keep from being, with one of the sentences above. */
export const companyNotAllowedReason = "company-not-allowed";
export const notAllowedByCompany = (message: string) =>
  new OpensteerError({ code: "forbidden", reason: companyNotAllowedReason, message });
/** The refusal to change what the company gave and manages. */
export const managedByCompany = (message: string) =>
  new OpensteerError({ code: "forbidden", reason: "company-managed", message });

/**
 * A chat would go on with an AI account of another owner: the company's in place of the person's
 * own, or the other way round. Nothing moves until they name `account`, having read this.
 */
export class AccountOwnerChanges extends OpensteerError {
  readonly account: HarnessInstanceId;
  constructor(
    { byCompany, id, name }: { byCompany: boolean; id: HarnessInstanceId; name: string },
    /** Messages wait in it, and go to the same account. */
    waiting: boolean,
  ) {
    const chat = waiting ? "This chat and its waiting messages" : "This chat";
    super({
      code: "conflict",
      reason: accountOwnerChangesReason,
      message: `${chat} would go on with ${byCompany ? `${name}, your company's account` : `your own account, ${name}`}.`,
    });
    this.account = id;
  }
}
/** A `company-` reason: every app says the Home's own sentence. */
export const accountOwnerChangesReason = "company-account-changes";

/**
 * What is said of an AI account the company gave, in our own words everywhere: the engine's and
 * the provider's may repeat the key. `account` is its name, or what stands for it.
 */
export const companyAccountSays = {
  /** A mistake in the rules, or IT deleted the key to stop the account. */
  noKey: (policy: Named, account = "this AI account") =>
    `There is no key from ${policy?.by ?? unnamedCompany} for ${account}.`,
  /** Its rules sign in to it in a way only a later version knows. */
  later: (account = "This AI account") => `${account} needs a newer Opensteer on this computer.`,
  managed: (policy: Named) => `${companyAsSubject(policy)} manages this AI account.`,
  /** What a task that ended with it says from then on, also after the company gives another. */
  takenBack: (policy: Named, when: "running" | "waiting") =>
    `${companyAsSubject(policy)} took this AI account back ${when === "running" ? "while the task was running" : "before the task could start"}.`,
  /** A conversation belongs to its engine, so only the person can say how the task goes on. */
  setUpAnew: (account: string, from: string, to: string) =>
    `${account} ${from === to ? "was set up again" : `now uses ${to} instead of ${from}`}. Choose a model for this task to go on.`,
  refused: (account: string) => `The key for ${account} was refused.`,
  unreachable: (account: string) => `${account} can't be reached from this computer right now.`,
  noModels: (account: string) => `${account} offers none of the models it should.`,
  ownComputer: (account: string) =>
    `${account} would lead to a program on this computer, which a company's account never uses.`,
  /** It may still answer, so nothing is wrong yet. */
  slow: (account: string) => `${account} takes long to answer. Work on it waits.`,
  engineMissing: (engine: string) => `${engine} is missing or can't start on this computer.`,
  engineOld: (engine: string, account: string) =>
    `${engine} on this computer is too old for ${account}.`,
  unsupported: (engine: string, account: string) =>
    `This version of Opensteer can't sign ${engine} in to ${account}.`,
  signedOut: "This AI account isn't signed in. Your company manages it.",
} as const;

interface AccountAnswer {
  readonly status: "authentication-required" | "error" | "unavailable";
  readonly detail: string;
}

/**
 * What it comes to when an engine does not call a company's account ready. Its own words only
 * choose: they may repeat the key. Only a refused key and an engine that is missing or too old are
 * for somebody to put right. Everything else is a moment, so it becomes an `error`, which work
 * waits for. The answer to its own answer is the same.
 */
export function companyAccountTrouble(
  { driverKind, name }: { readonly driverKind: string; readonly name: string },
  { detail, status }: AccountAnswer,
) {
  const is = (words: RegExp) => words.test(detail);
  const engine = harnessDriverLabel(driverKind);
  const says = companyAccountSays;
  if (
    is(
      /\b(?:401|403)\b|unauthori[sz]ed|invalid api key|authentication|rejected the api key|was refused/iu,
    )
  )
    return { code: "account-refused", detail: says.refused(name), status } as const;
  if (status === "authentication-required")
    return { code: "account-refused", detail: says.signedOut, status } as const;
  if (is(/not installed|needs repair|could not start|is missing or can't start/iu))
    return { code: "account-engine-missing", detail: says.engineMissing(engine), status } as const;
  if (is(/>=\s*\d|\bneeds? \S* ?\d+\.\d|\bupdate (?:it|\S+) to \d|is too old for/iu))
    return {
      code: "account-engine-outdated",
      detail: says.engineOld(engine, name),
      status,
    } as const;
  const moment = "error";
  return is(/no [^.]*models|not report any|none of the models/iu)
    ? ({ code: "account-no-models", detail: says.noModels(name), status: moment } as const)
    : ({ code: "account-unreachable", detail: says.unreachable(name), status: moment } as const);
}

/** The same for a catalog of any account: the person's own keeps its engine's answer. */
export function accountAnswer<T extends AccountAnswer | { readonly status: "preparing" | "ready" }>(
  account: {
    readonly driverKind: string;
    readonly name: string;
    readonly providedBy: string | null;
  },
  catalog: T,
): T {
  if (account.providedBy === null || catalog.status === "ready" || catalog.status === "preparing")
    return catalog;
  const { detail, status } = companyAccountTrouble(account, catalog as AccountAnswer);
  return { ...catalog, detail, status };
}

/** Why a company's account runs nothing now, on any model. */
export function withheldReason(withheld: AccountWithheld, policy: Named): string {
  if (withheld === "no-key") return companyAccountSays.noKey(policy);
  if (withheld === "later") return companyAccountSays.later();
  return withheld === "suspended"
    ? whileSuspended(policy, "this AI account waits")
    : noLongerProvidedBy(policy, "this AI account");
}

/** By `providedBy`, the company's key for an AI account it gave; null for the person's own. */
interface OwnedAccount {
  readonly providedBy: string | null;
}
/** What an app reads of an AI account the company gave: it can be turned off, and not removed. */
export const givenAccount = ({ providedBy }: OwnedAccount) =>
  providedBy === null ? {} : { company: { required: true } };
/** The owner of whatever is only ever the person's. */
export const ownAccount: OwnedAccount = { providedBy: null };
/**
 * Whether two AI accounts have one owner, the company or the person. A chat keeps the owner of its
 * account: whatever else works on it, or for it, runs on an account of the same one, and only the
 * person changes that.
 */
export function sameAccountOwner(one: OwnedAccount, other: OwnedAccount): boolean {
  return (one.providedBy === null) === (other.providedBy === null);
}

/** Why an agent may not take a chat's work to `account`, which has another owner than the chat's. */
export function accountOwnerStays(
  { name, providedBy }: OwnedAccount & { readonly name: string },
  policy: Named,
): string {
  const company = `from ${policy?.by ?? unnamedCompany}`;
  const own = "the person's own";
  return `${name} is ${providedBy === null ? own : company}, and this work is on an AI account ${providedBy === null ? company : `that is ${own}`}. Only the person can take it from one to the other.`;
}

/** An account as the company's rules see it. */
interface RuledAccount {
  /** The company's key for the account, null for the person's own. */
  readonly providedBy: string | null;
  /** That none of its models runs now, whatever the rules named. */
  readonly withheld?: AccountWithheld | undefined;
}

/**
 * Why nothing runs on an AI account now that the company decides about, whatever state the account
 * is in; null when the company leaves it alone. Whoever lists an account says this first: signing
 * it in or turning it on would change nothing.
 */
export function accountRefusal(
  { providedBy, withheld }: RuledAccount,
  policy: CompanyPolicy | null,
): string | null {
  if (withheld) return withheldReason(withheld, policy);
  return providedBy === null && policy?.only.has("accounts") ? notAllowedBy(policy) : null;
}

/**
 * Whether an AI account may be used with a model now. Everything that lists, chooses, stores or
 * runs a model asks this and nothing else.
 *
 * `account.providedBy` is the company's key for the account, null for the person's own.
 * `account.models` are the models its rules name (`CompanyAccount.modelIds`): null for all of them.
 * `account.withheld` says that none runs now, whatever the rules named: the company took the
 * account back or sends no key for it, or is suspended.
 */
export function usable(input: {
  readonly account: RuledAccount & { readonly models: ReadonlySet<string> | null };
  readonly model: { readonly providerId: string; readonly modelId: string };
  /** The person's own allowed models. */
  readonly allowed: AllowedModels | null;
  readonly policy: CompanyPolicy | null;
}):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      /** It is the company's doing: asking the engine again changes nothing, nor can the person. */
      readonly withheld?: true;
    } {
  const { account, model, policy } = input;
  const withhold = (reason: string) => ({ ok: false, reason, withheld: true }) as const;
  // What the person cannot change comes before what they can.
  const refusal = accountRefusal(account, policy);
  if (refusal !== null) return withhold(refusal);
  if (account.models && !account.models.has(model.modelId))
    return withhold(notAllowedBy(policy ?? { by: unnamedCompany }));
  const own = modelAccessReason(input.allowed ?? undefined, model);
  return own ? { ok: false, reason: own } : { ok: true };
}
