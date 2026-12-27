import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  catalogDefaultModelSelection,
  companyAccountSays,
  companyAccountTrouble,
  harnessDriverLabel,
  OpensteerError,
  type CompanyAccount,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@opensteer/core";
import {
  accountComputer,
  followedAccounts,
  hasWorkUnderWay,
  listProvidedAccounts,
  personalDeploymentOwner,
  removeProvidedAccount,
  setProvidedState,
  updateProvidedAccount,
  type CompanyInForce,
  type OpensteerStore,
  type ProvidedAccountRecord,
} from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import type { HarnessInstanceCatalog, RunnerHarnessDriver } from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { Clock } from "@opensteer/shared/clock";
import {
  harnessInspectionDefinition,
  type HarnessCatalogReconciliationOwner,
  type HarnessCatalogRecorder,
} from "../agents/harness-catalogs.js";
import type { HarnessAuthenticationCoordinator } from "../identity/harness-authentication-coordinator.js";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";
import { accountGone } from "./company-limits.js";
import type { CompanyAccountReport } from "./company-state.js";

/** One account's sign-in and inspection, so one that hangs holds up nobody for long. */
const accountTimeoutMs = 60_000;
const signInPollMs = 150;
/** How long a company's gateway may take to list its models. */
const answerTimeoutMs = 60_000;

type Code = NonNullable<CompanyAccountReport["code"]>;
/** Why an account is not ready, in our own words: the engine's and provider's may hold the key. */
class AccountProblem extends Error {
  readonly code: Code;
  constructor(code: Code, message: string) {
    super(message);
    this.code = code;
  }
}
/** Nothing is wrong: its computer, its engine, its address or newer rules are on their way. */
class AccountWaits extends Error {}

/**
 * Keeps this Home's rows for the company's AI accounts as the rules in force say, on the main
 * computer: an ordinary account each, signed in with the company's key by the engine's own
 * unattended method.
 *
 * - Its key, name, sizes, address or service change: the same row takes them over, so its tasks
 *   stay on it. New settings wait for work under way to end.
 * - Its key is missing: its work stops and the computer forgets the sign-in. The row and its tasks
 *   stay, for the day the key is there again.
 * - The rules no longer name it, or name another engine: it is taken back. Its work stops, its
 *   sign-in is cleared and its row goes. A conversation belongs to its engine, so there the person
 *   chooses how a task goes on.
 * - Another computer is the main one now: the row there is taken back once this one has its own and
 *   no task, message or choice waits to go on from it (`FollowingWork`).
 *
 * One pass looks at all of them, each alone. It runs when the rules change, when a computer
 * attaches, when an account's row or readiness changes, and again with a growing delay while
 * something is left to do. Without a company, or while it is suspended, it reads nothing and arms
 * nothing. Only the main computer does any of it, and not while it is being copied for a move: the
 * other one gives and takes back by itself.
 */
export class CompanyAccounts {
  readonly #options: CompanyAccountsOptions;
  readonly #drain: DeadlineDrain;
  readonly #closing = new AbortController();
  readonly #unsubscribe: () => void;
  #started = false;
  /** What the last pass said of each account it found or made, to notice a change since. */
  readonly #ready = new Map<HarnessInstanceId, boolean>();
  /** Accounts whose change waits for work under way on them to end. */
  readonly #busy = new Set<HarnessInstanceId>();
  /** Accounts a pass has looked at under the rules in force, and left as they are. */
  readonly #settled = new Set<HarnessInstanceId>();

  constructor(options: CompanyAccountsOptions) {
    this.#options = options;
    this.#drain = new DeadlineDrain({
      drain: () => this.#pass(),
      onError: options.onError,
      ...(options.clock ? { clock: options.clock } : {}),
    });
    this.#unsubscribe = options.store.company.subscribe(() => {
      this.#settled.clear();
      this.wake();
    });
  }

  /**
   * From here on it sets accounts up and takes them back: not before the Home knows whether it still
   * has its lease, nor on a restored one before its owner resumes it.
   */
  start(): void {
    this.#started = true;
    this.wake();
  }

  /**
   * Something an account depends on may have changed. Nothing happens without a company, nor while
   * it is suspended: what it gave stays as it is, here and on the computer.
   */
  wake(): void {
    const { current } = this.#options.store.company;
    if (this.#started && current && !current.suspended) this.#drain.wake();
  }

  /** The Home stored what an account's computer says of it now. */
  observe(id: HarnessInstanceId, status: HarnessInstanceCatalog["status"]): void {
    const ready = this.#ready.get(id);
    if (ready !== undefined && ready !== (status === "ready")) this.wake();
  }

  /** A Run ended, maybe the last one a change waits for. */
  workEnded(): void {
    if (this.#busy.size) this.wake();
  }

  /** False while an account may be between two sign-ins: a Run due on it now is sent later. */
  isSettled(id: HarnessInstanceId): boolean {
    return this.#settled.has(id);
  }

  settled(): Promise<unknown> {
    return this.#drain.settled();
  }

  async close(): Promise<void> {
    this.#unsubscribe();
    this.#closing.abort();
    await this.#drain.close();
  }

  async #pass() {
    const { admit, mainComputer, store } = this.#options;
    const inForce = store.company.current;
    if (!inForce || inForce.suspended) return null;
    // Counted before it asks: a seal is either seen here or waits. Its end, and a lease, wake this.
    const release = admit();
    if (!release) return null;
    try {
      return (await mainComputer()) === "yes" ? await this.#keep(inForce) : null;
    } finally {
      release();
    }
  }

  async #keep(inForce: CompanyInForce) {
    const { store, report, mainEnvironment, onError } = this.#options;
    const given = inForce.rules?.accounts ?? new Map<string, CompanyAccount>();
    const main = await mainEnvironment();
    const rows = await listProvidedAccounts(store.database);
    const kept = new Map<string, ProvidedAccountRecord>();
    /** Still given, on a computer that was the main one before. */
    const former: ProvidedAccountRecord[] = [];
    /** Whether the person had turned off the account a new row takes the place of. */
    const off = new Set<string>();
    let unfinished = false;
    this.#busy.clear();

    const gone: ProvidedAccountRecord[] = [];
    for (const row of rows) {
      const still = !row.removedAt && row.driverKind === given.get(row.providedBy)?.engine;
      if (still && row.environmentId === main) {
        kept.set(row.providedBy, row);
        continue;
      }
      (still ? former : gone).push(row);
      this.#ready.delete(row.id);
      if (row.removedAt) continue;
      if (row.enabled) off.delete(row.providedBy);
      else off.add(row.providedBy);
      if (still) continue;
      // Out of every list first, so its successor can take its place whatever becomes of the rest.
      await removeProvidedAccount(store.database, row.environmentId, row.id).catch(
        (error: unknown) => {
          unfinished = true;
          onError(error);
        },
      );
    }

    const [cleared, reports] = await Promise.all([
      Promise.all(
        gone.map((row) =>
          this.#takeBack(row, inForce).catch((error: unknown) => {
            onError(error);
            return false;
          }),
        ),
      ),
      Promise.all(
        [...given].map(([key, account]) =>
          this.#account({ account, enabled: !off.has(key), former, inForce, kept, key, main })
            .finally(() => {
              const row = kept.get(key);
              if (row) this.#settled.add(row.id);
            })
            .catch((error: unknown): AccountOutcome => {
              const named = { key, name: account.name };
              if (error instanceof AccountProblem)
                return {
                  done: false,
                  report: { ...named, state: "error", code: error.code, problem: error.message },
                };
              // Its message may be the engine's: it is neither shown nor logged, only its code.
              if (!(error instanceof AccountWaits))
                onError(
                  new Error(
                    `An AI account of the company could not be set up (${error instanceof OpensteerError ? error.code : "failed"})`,
                  ),
                );
              return { done: false, report: { ...named, state: "waiting" } };
            }),
        ),
      ),
    ]);
    unfinished ||= cleared.includes(false) || reports.some(({ done }) => !done);
    // Without a row here nothing can go on yet, and what brings one wakes this.
    const replaced = former.filter((row) => kept.has(row.providedBy));
    const followed = replaced.length > 0 ? await followedAccounts(store.database) : [];
    for (const row of replaced)
      try {
        if (followed.some(({ harnessInstanceId }) => harnessInstanceId === row.id))
          unfinished = true;
        else {
          await removeProvidedAccount(store.database, row.environmentId, row.id);
          unfinished = !(await this.#takeBack(row, inForce)) || unfinished;
        }
      } catch (error) {
        unfinished = true;
        onError(error);
      }
    // With nothing given any more, the empty report says that nothing is left here either.
    if (given.size > 0 || !unfinished)
      report(
        inForce,
        reports.map(({ report: said }) => {
          const id = kept.get(said.key)?.id;
          return id ? { ...said, id } : said;
        }),
      );
    return unfinished ? retryWithBackoff : null;
  }

  /** Whether nothing of it is left: its work ended and its computer forgot the key. */
  async #takeBack(row: ProvidedAccountRecord, inForce: CompanyInForce): Promise<boolean> {
    const { store, wakeExecution } = this.#options;
    await store.stopRunsOnWithdrawnAccount(
      row.id,
      accountGone(row, inForce, "running"),
      wakeExecution,
    );
    return this.#forget(row, "remove");
  }

  /**
   * Takes its sign-in off the computer once no work there needs it: `remove` with everything the
   * computer keeps for the account, `logout` so that its conversations stay. False when that is
   * still to be done.
   */
  async #forget(row: ProvidedAccountRecord, how: "logout" | "remove"): Promise<boolean> {
    const { store, runners, authentication } = this.#options;
    if (await this.#works(row)) return false;
    if (row.providedDigest === null) return true;
    // A computer the person removed is asked nothing any more.
    const kind = await accountComputer(store.database, row.environmentId);
    if (kind) {
      if (!runners.identityForEnvironment(row.environmentId)) return false;
      const at = {
        environment: { id: row.environmentId, kind },
        harness: harnessInspectionDefinition(row),
      };
      const left = await authentication[how](at, this.#signal());
      // A computer that can't just now says so in its answer, for one while it is still at it.
      if (left.environmentStatus === "disconnected" || left.authentication.status !== "not-started")
        return false;
    }
    await setProvidedState(store.database, row.id, { providedDigest: null });
    return true;
  }

  async #works({ id }: ProvidedAccountRecord): Promise<boolean> {
    const works = await hasWorkUnderWay(this.#options.store.database, id);
    if (works) this.#busy.add(id);
    return works;
  }

  async #account(input: AccountInput): Promise<AccountOutcome> {
    const { account, inForce, kept, key, main } = input;
    const former = input.former.filter(({ providedBy }) => providedBy === key);
    const { definitions, store, runners, wakeExecution } = this.#options;
    const { database } = store;
    const { name, source: sourceId } = account;
    const named = { key, name };
    const runner = main && runners.identityForEnvironment(main);
    let row = kept.get(key);
    // Another account is the one now. Marked again later, this one is taken again.
    if (row?.providedStart && !account.default) {
      await setProvidedState(database, row.id, { providedStart: false });
      row = { ...row, providedStart: false };
    }
    /** Nothing may run on it as it is: its work stops for `why`, and its computer forgets the key. */
    const withhold = async (
      code: Code,
      problem: string,
      why = problem,
      from = row ? [row] : [],
    ): Promise<AccountOutcome> => {
      let done = true;
      for (const one of from) {
        this.#ready.delete(one.id);
        await store.stopRunsOnWithdrawnAccount(one.id, why, wakeExecution);
        done = (await this.#forget(one, "logout")) && done;
      }
      return { done, report: { ...named, state: "error", code, problem } };
    };
    // Without a key nothing may run on it anywhere. For any other reason what is to follow here waits.
    const everywhere = row ? [row, ...former] : former;
    if (account.secret === null)
      return withhold(
        "opensteer-outdated",
        companyAccountSays.later(name),
        companyAccountSays.later(),
        everywhere,
      );
    const secret = inForce.secrets.get(account.secret);
    // Rules and secrets are stored together, so this is no moment in between: IT deletes a key to
    // stop its account, whether or not the person had turned it off.
    if (secret === undefined) {
      const { noKey } = companyAccountSays;
      return withhold(
        "account-secret-missing",
        noKey(inForce.policy, name),
        noKey(inForce.policy),
        everywhere,
      );
    }
    // Its engine would send the key, and the person's chats, to whatever listens there.
    const leadsHere = account.baseUrl ? await this.#options.leadsHere(account.baseUrl) : false;
    if (leadsHere) return withhold("account-own-computer", companyAccountSays.ownComputer(name));
    if (row && !row.enabled) {
      this.#ready.delete(row.id);
      return { done: true, report: { ...named, state: "off" } };
    }
    // Nobody knows where the address leads right now: nothing is set up for it, and it is asked again.
    if (leadsHere === undefined)
      throw new AccountProblem("account-unreachable", companyAccountSays.unreachable(name));
    const digest = this.#digest(account, secret);
    // Its computer is away: what is set up there stays as it is, and attaching wakes the pass.
    if (!main || !runner) {
      const state = row?.providedDigest === digest ? "ready" : "waiting";
      return { done: true, report: { ...named, state } };
    }
    const plan = signInPlan(account, runner.modules.agents?.harnessDrivers ?? []);
    // An engine that comes with a later version may sign in to it, so it is looked at again.
    if (plan instanceof AccountProblem)
      return { ...(await withhold(plan.code, plan.message)), done: false };
    if (!row) {
      const made = await store.createHarnessInstance({
        config: plan.config,
        driverKind: plan.driverKind,
        enabled: input.enabled,
        environmentId: main,
        name,
        providedBy: key,
        sourceId,
        stateKind: "isolated",
      });
      // The person's choices follow, and what they chose after the company's stays the last one.
      const state = {
        providedDigest: null,
        providedStart: former.some(({ providedStart }) => providedStart),
      };
      if (state.providedStart) await setProvidedState(database, made.id, state);
      row = { ...made, ...state, providedBy: key };
    }
    kept.set(key, row);
    if (!row.enabled) return { done: true, report: { ...named, state: "off" } };
    // From here on it may be signed out for a moment. Work sent before this counts as under way.
    if (row.providedDigest !== digest) this.#settled.delete(row.id);
    const address = (row.config as { readonly baseUrl?: unknown } | null)?.baseUrl ?? null;
    if (
      (row.sourceId !== sourceId || address !== account.baseUrl) &&
      !(await this.#forget(row, "logout"))
    )
      return { done: false, report: { ...named, state: "waiting" } };
    let done = true;
    const changed = row.sourceId !== sourceId || !isDeepStrictEqual(row.config, plan.config);
    if (changed || row.name !== name) {
      // Its engine takes new settings between Runs; until then it works on with the old ones.
      done = !changed || !(await this.#works(row));
      const settings = done ? { config: plan.config, sourceId } : {};
      const { id } = row;
      const next = await updateProvidedAccount(database, { id, name, ...settings });
      row = { ...row, ...next, providedBy: key };
    }
    const target = { environmentId: main, row, generation: runner.connectionGeneration, inForce };
    const catalog = await store.getHarnessCatalog(main, row.id);
    const signedIn =
      row.providedDigest === digest &&
      !row.reportedSignedOut &&
      catalog?.status !== "authentication-required";
    if (!signedIn || catalog?.status !== "ready") {
      this.#ready.delete(row.id);
      // Its computer takes the settings of now before it is asked anything under them.
      await definitions.syncDefinitions(main, this.#signal());
      if (!signedIn) await this.#signIn(target, plan.methodId, secret, digest);
      await this.#inspect(target);
    }
    const current = await store.getHarnessCatalog(main, row.id);
    this.#ready.set(row.id, current?.status === "ready");
    // What it answered was not kept: its computer left, or newer settings came.
    if (current?.status !== "ready") throw new AccountWaits("Its answer is out of date");
    if (!current.models.some((model) => !model.unavailableReason))
      throw new AccountProblem("account-no-models", companyAccountSays.noModels(name));
    // Ready for the first time, or marked only now: it is the person's last choice from here on, as
    // if they had just made it. Theirs count as always after that.
    const starts = account.default && !row.providedStart;
    const modelSelection = starts ? catalogDefaultModelSelection(current) : null;
    const owner = modelSelection && (await personalDeploymentOwner(database));
    if (modelSelection && owner) {
      // The company may have marked another one while this was set up.
      this.#stillInForce(target);
      const selection = { environmentId: main, harnessInstanceId: row.id, modelSelection };
      await store.rememberExecutionChoice(owner, { selection, picked: true });
      await setProvidedState(database, row.id, { providedStart: true });
    }
    return { done, report: { ...named, state: "ready" } };
  }

  async #signIn(target: Target, methodId: string, secret: string, digest: string): Promise<void> {
    const { authentication, store } = this.#options;
    const { row, environmentId } = target;
    const signal = this.#signal();
    const at = {
      environment: { id: environmentId, kind: "main" as const },
      harness: harnessInspectionDefinition(row),
    };
    const next = async () => {
      await delay(signInPollMs, undefined, { signal });
      return (await authentication.read(at, signal)).authentication;
    };
    // The computer may hold a key from here on, whatever comes of it.
    await setProvidedState(store.database, row.id, { providedDigest: signInUnderWay });
    let state = (await authentication.ensure(at, signal, { methodId })).authentication;
    while (state.status === "not-started") {
      this.#stillInForce(target);
      state = await next();
    }
    if (state.status !== "pending" || state.challenge.kind !== "secret-input")
      throw new AccountWaits("The engine asked for something else than a key");
    this.#stillInForce(target);
    state = (await authentication.submit(at, secret, signal)).authentication;
    while (state.status === "pending") state = await next();
    if (state.status !== "ready")
      throw new AccountProblem("account-refused", companyAccountSays.refused(row.name));
    await setProvidedState(store.database, row.id, { providedDigest: digest });
  }

  /** Asks the engine what the account offers now, and says in our own words what is wrong. */
  async #inspect({ row, environmentId, generation }: Target) {
    const { catalogs, runners } = this.#options;
    const inspectedAt = Date.now();
    const [answer] = await runners.inspectHarnesses(
      environmentId,
      [harnessInspectionDefinition(row)],
      this.#signal(),
      { fresh: true },
    );
    if (!answer) throw new AccountWaits("Its computer left");
    await catalogs.recordHarnessCatalogs({
      catalogs: [answer],
      connectionGeneration: generation,
      environmentId,
      expectedRevisions: new Map([[row.id, row.runtimeRevision]]),
      inspectedAt,
    });
    if (answer.status === "ready") return;
    this.#ready.set(row.id, false);
    if (answer.status === "preparing") throw new AccountWaits("It is getting ready");
    const { code, detail } = companyAccountTrouble(row, answer);
    // It was just given the key, so an engine that asks for one did not take it.
    throw new AccountProblem(
      code,
      code === "account-refused" ? companyAccountSays.refused(row.name) : detail,
    );
  }

  #stillInForce({ environmentId, generation, inForce }: Target): void {
    const { runners, store } = this.#options;
    if (
      store.company.current !== inForce ||
      runners.identityForEnvironment(environmentId)?.connectionGeneration !== generation
    )
      throw new AccountWaits("The rules or its computer changed");
  }

  #signal(): AbortSignal {
    return AbortSignal.any([this.#closing.signal, AbortSignal.timeout(accountTimeoutMs)]);
  }

  /** Keyed by this Home, so a stored digest cannot be used to test guesses at the key. */
  #digest(account: CompanyAccount, secret: string): string {
    const { baseUrl, engine, source } = account;
    return createHmac("sha256", this.#options.digestKey)
      .update(canonicalJson(["opensteer:company-account:v1", engine, source, baseUrl, secret]))
      .digest("hex");
  }
}

export interface CompanyAccountsOptions {
  readonly store: Pick<
    OpensteerStore,
    | "company"
    | "createHarnessInstance"
    | "database"
    | "getHarnessCatalog"
    | "rememberExecutionChoice"
    | "stopRunsOnWithdrawnAccount"
  >;
  readonly catalogs: HarnessCatalogRecorder;
  /** Hands a computer the settings of its accounts. */
  readonly definitions: Pick<HarnessCatalogReconciliationOwner, "syncDefinitions">;
  readonly runners: Pick<RunnerRegistry, "identityForEnvironment" | "inspectHarnesses">;
  readonly authentication: Pick<
    HarnessAuthenticationCoordinator,
    "ensure" | "logout" | "read" | "remove" | "submit"
  >;
  /** Where the main computer runs tasks; null while the Home has none. */
  readonly mainEnvironment: () => Promise<EnvironmentId | null>;
  /**
   * Whether an address of the company's leads to this very computer, undefined while that is not
   * known (`leadsToThisComputer`).
   */
  readonly leadsHere: (url: string) => Promise<boolean | undefined>;
  readonly digestKey: Buffer;
  readonly report: (applied: CompanyInForce, accounts: readonly CompanyAccountReport[]) => void;
  readonly wakeExecution: () => void;
  /** As for the rest of the company (`CompanyServiceOptions`). */
  readonly mainComputer: () => Promise<"yes" | "held" | "no">;
  readonly admit: () => (() => void) | undefined;
  readonly onError: (error: unknown) => void;
  readonly clock?: Clock;
}
interface AccountInput {
  readonly account: CompanyAccount;
  /** How a new row starts. */
  readonly enabled: boolean;
  /** The rows of computers that were the main one before. */
  readonly former: readonly ProvidedAccountRecord[];
  readonly inForce: CompanyInForce;
  /** The row of each account that has one; a new one is added. */
  readonly kept: Map<string, ProvidedAccountRecord>;
  readonly key: string;
  readonly main: EnvironmentId | null;
}
interface AccountOutcome {
  /** False while a later pass has something to do for it. */
  readonly done: boolean;
  readonly report: CompanyAccountReport;
}
interface Target {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly inForce: CompanyInForce;
  readonly row: ProvidedAccountRecord;
}

/** In place of a digest between giving a computer a key and knowing that it took it. */
const signInUnderWay = "under-way";

/**
 * How an engine of this computer is signed in to an account with nobody there, from what the
 * engine declares of its sources: the Host knows no engine by name. The problem, where this version
 * of the engine can't be.
 */
export function signInPlan(account: CompanyAccount, drivers: readonly RunnerHarnessDriver[]) {
  const label = harnessDriverLabel(account.engine);
  const driver = drivers.find(({ driverKind }) => driverKind === account.engine);
  if (!driver || driver.readiness === "unavailable")
    throw new AccountProblem("account-engine-missing", companyAccountSays.engineMissing(label));
  const source = driver.sources.find(({ sourceId }) => sourceId === account.source);
  const unsupported = new AccountProblem(
    "account-engine-outdated",
    companyAccountSays.unsupported(label, account.name),
  );
  if (!source?.unattended || !source.stateKinds.includes("isolated")) return unsupported;
  const config: Record<string, unknown> = {};
  for (const field of source.unattended.needsNoFields ? [] : source.fields) {
    const value = field.id === "baseUrl" ? account.baseUrl : field.defaultValue;
    if (value) config[field.id] = value;
    else if (field.required !== false) return unsupported;
  }
  if ((config.baseUrl ?? null) !== account.baseUrl) return unsupported;
  // How fast its gateway answers is not the person's to change, so work on it waits.
  if (source.kind === "compatible-endpoint") config.answerTimeoutMs = answerTimeoutMs;
  // Sizes for the engines that take them. Which models may run is `usable`'s alone.
  const sized = Object.entries(account.models ?? {}).filter(([, model]) => model.contextWindow);
  if (source.modelSettings && sized.length) config.models = Object.fromEntries(sized);
  return { config, driverKind: driver.driverKind, methodId: source.unattended.methodId };
}
