import { isDeepStrictEqual } from "node:util";
import {
  createId,
  harnessDriverLabel,
  nextAccountName,
  OpensteerError,
  type EnvironmentId,
  type HarnessInstanceId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  accountLine,
  continueAtMainComputer,
  followedAccounts,
  knownAccounts,
  placeChoices,
  placeFollowingTasks,
  sameLine,
  type FollowedAccount,
  type AccountOrigin,
  type FollowingAccount,
  type HarnessInstanceRecord,
  type KnownAccount,
  type OpensteerStore,
} from "@opensteer/database";
import type { PersonalCommitReaction } from "@opensteer/database/personal-mutation";
import type { HarnessObservedConnection } from "@opensteer/protocol";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";

interface FollowingWorkOptions {
  readonly store: OpensteerStore;
  /** The boot of the computer connected for an environment now. */
  readonly connectedBoot: (environmentId: EnvironmentId) => string | null;
  /** The computer connected, and what engines it has are among its accounts. */
  readonly accountsKnown: (environmentId: EnvironmentId) => boolean;
  /** The computer has an account its Runner doesn't know yet. */
  readonly onAccountAdded: (environmentId: EnvironmentId) => void;
  /** Ends once the company's AI accounts are on this main computer, as far as they can be. */
  readonly companyAccounts: () => Promise<unknown>;
  readonly onError: (error: unknown) => void;
}

/**
 * Places the tasks and automations a change of the main computer left waiting
 * (`packages/database/src/following-work.ts`) once the new main computer has connected with its
 * AI engines, and later what a task's former computer still held.
 */
export class FollowingWork {
  readonly #options: FollowingWorkOptions;
  readonly #drain: DeadlineDrain;
  /** One at a time, so that no account is added twice. */
  readonly #matching = new MutationQueue();
  /** Nothing waits any more; only a Host's start finds more. */
  #settled = false;

  constructor(options: FollowingWorkOptions) {
    this.#options = options;
    this.#drain = new DeadlineDrain({
      drain: async () => {
        if (this.#settled) return null;
        try {
          await this.#place();
          return null;
        } catch (error) {
          options.onError(error);
          return retryWithBackoff;
        }
      },
      onError: options.onError,
    });
  }

  /** The main computer connected, or its accounts are known now. */
  wake(): void {
    if (!this.#settled) this.#drain.wake();
  }

  /** A stop on the former computer was confirmed after all, or an account answered. */
  observe(reaction: PersonalCommitReaction): void {
    if (
      reaction.type === "triggerSchedulesChanged" ||
      reaction.type === "harnessCatalogRecorded" ||
      (reaction.type === "runFinished" && !reaction.attemptOnly)
    )
      this.wake();
  }

  async idle(): Promise<void> {
    await this.#drain.settled();
  }

  async close(): Promise<void> {
    await this.#drain.close();
  }

  /** One task of the person's goes on at the main computer, wherever it was. */
  async continueTask(ownerId: UserId, threadId: ThreadId): Promise<void> {
    const { store } = this.#options;
    const environmentId = await this.#mainEnvironment();
    const task = await store.getThreadForOwner(threadId, ownerId);
    if (!task) throw new OpensteerError({ code: "not_found", message: "Task not found" });
    const { accountsKnown, connectedBoot } = this.#options;
    // Just connected, it hasn't said yet which accounts it has.
    const starting =
      environmentId && connectedBoot(environmentId) !== null && !accountsKnown(environmentId);
    const followed = await followedAccounts(store.database, threadId);
    const accounts = environmentId && !starting && (await this.#accounts(environmentId, followed));
    if (
      !environmentId ||
      !accounts ||
      !accounts.has(task.harnessInstanceId) ||
      withoutCounterpart(accounts, followed).length > 0
    )
      throw new OpensteerError({
        code: "conflict",
        message: "Your main computer has no AI account that can run this task yet.",
        retryable: true,
      });
    await continueAtMainComputer(store.database, {
      ownerId,
      threadId,
      environmentId,
      accounts,
      connectedBootId: connectedBoot(task.environmentId),
    });
  }

  async #place(): Promise<void> {
    const { store } = this.#options;
    const followed = await followedAccounts(store.database);
    if (followed.length === 0) {
      this.#settled = true;
      return;
    }
    const environmentId = await this.#mainEnvironment();
    // What engines it has is part of the answer to which account takes whose place.
    if (!environmentId || !this.#options.accountsKnown(environmentId)) return;
    await this.#options.companyAccounts();
    const accounts = await this.#accounts(environmentId, followed, true);
    await placeChoices(store.database, { environmentId, accounts });
    let after: ThreadId | null = null;
    do {
      const page: Awaited<ReturnType<typeof placeFollowingTasks>> = await placeFollowingTasks(
        store.database,
        { environmentId, accounts, waiting: withoutCounterpart(accounts, followed), after },
      );
      after = page.last;
    } while (after !== null);
  }

  /** The main computer's place for tasks, once it holds Agent home and has connected. */
  async #mainEnvironment(): Promise<EnvironmentId | null> {
    const row = await this.#options.store.database
      .selectFrom("personalSettings")
      .innerJoin(
        "executionEnvironments",
        "executionEnvironments.runnerId",
        "personalSettings.agentHomeComputerId",
      )
      .select("executionEnvironments.id")
      .where("personalSettings.agentHomeRebind", "=", false)
      .where("executionEnvironments.kind", "=", "main")
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /**
   * For each account its counterpart on the main computer (`counterpartAccounts`), added if need
   * be. After a move (`moved`) both remember each other. An account of the company's goes on as
   * the one it gave this computer under the same name: nobody adds that but the company, and it
   * takes no place of the person's own.
   */
  #accounts(
    environmentId: EnvironmentId,
    followed: readonly FollowedAccount[],
    moved = false,
  ): Promise<ReadonlyMap<HarnessInstanceId, FollowingAccount>> {
    return this.#matching.run(() => this.#counterparts(environmentId, followed, moved));
  }

  async #counterparts(
    environmentId: EnvironmentId,
    followed: readonly FollowedAccount[],
    moved: boolean,
  ): Promise<ReadonlyMap<HarnessInstanceId, FollowingAccount>> {
    const { accountsKnown, onAccountAdded, store } = this.#options;
    const computers = new Set([environmentId, ...followed.map((account) => account.environmentId)]);
    const [known, there, catalogs] = await Promise.all([
      knownAccounts(store.database),
      store.listHarnessInstances({ environmentIds: [environmentId], includeRemoved: true }),
      store.listHarnessCatalogs([...computers]),
    ]);
    const signedInAs: SignedInAs = (id) =>
      catalogs
        .find(({ harnessInstanceId }) => harnessInstanceId === id)
        ?.catalog.connections.find(({ status }) => status === "connected");
    const isOwn = (account: { readonly providedBy?: string | null }) => !account.providedBy;
    const own = followed.filter(isOwn);
    const counterparts = counterpartAccounts({
      environmentId,
      followed: own,
      known,
      signedInAs,
      there: there.filter(isOwn),
    });
    const accounts = new Map<HarnessInstanceId, FollowingAccount>();
    for (const former of followed) {
      const given = there.find(
        (account) =>
          !isOwn(former) &&
          account.providedBy === former.providedBy &&
          account.driverKind === former.driverKind &&
          account.removedAt === null,
      );
      if (given) accounts.set(former.harnessInstanceId, { harnessInstanceId: given.id });
    }
    const origins = new Map<HarnessInstanceId, AccountOrigin>();
    const names = there.filter(({ removedAt }) => removedAt === null).map(({ name }) => name);
    for (const former of own) {
      const { harnessInstanceId, stateKind } = former;
      const found = counterparts.get(harnessInstanceId);
      if (found === undefined) continue;
      const origin: AccountOrigin = {
        cameFrom: harnessInstanceId,
        wasSignedInAs: signedInAs(harnessInstanceId)?.accountLabel ?? former.wasSignedInAs,
      };
      if (found !== null) {
        accounts.set(harnessInstanceId, { harnessInstanceId: found.id });
        if (!moved) continue;
        // A line is only ever joined, never cut: at the end that leads nowhere yet.
        const joined = accountLine(known, harnessInstanceId).some(({ id }) => id === found.id);
        const before = found.cameFrom ?? null;
        const cameFrom = before ?? (joined ? null : harnessInstanceId);
        if (before !== cameFrom || found.wasSignedInAs !== origin.wasSignedInAs)
          origins.set(found.id, { ...origin, cameFrom });
        if (!joined && before && !former.cameFrom)
          origins.set(harnessInstanceId, {
            cameFrom: found.id,
            wasSignedInAs: former.wasSignedInAs,
          });
        continue;
      }
      const settings =
        accountsKnown(environmentId) && (await store.getHarnessInstance(harnessInstanceId));
      if (!settings) continue;
      const name = nextAccountName(settings.name, names);
      names.push(name);
      const ambientThere = there.some(
        (account) =>
          account.driverKind === former.driverKind &&
          account.stateKind === "ambient" &&
          account.removedAt === null,
      );
      // Its settings come along. Its sign-in stays on the computer it was made on.
      const added = await store.createHarnessInstance({
        ...origin,
        accentColor: settings.accentColor ?? null,
        config: settings.config,
        driverKind: settings.driverKind,
        enabled: settings.enabled,
        environmentId,
        extraModels: settings.extraModels,
        id: createId("harnessInstance"),
        name,
        sourceId: settings.sourceId,
        stateKind: ambientThere ? "isolated" : stateKind,
      });
      accounts.set(harnessInstanceId, { harnessInstanceId: added.id });
      onAccountAdded(environmentId);
    }
    await store.recordAccountOrigins(origins);
    return accounts;
  }
}

/**
 * What has no counterpart yet. A message for it waits with its task: with the company's accounts
 * among them, the task's own may be another owner's. Without a company it goes on with its task.
 */
const withoutCounterpart = (
  accounts: ReadonlyMap<HarnessInstanceId, FollowingAccount>,
  followed: readonly FollowedAccount[],
): readonly HarnessInstanceId[] =>
  followed.some(({ providedBy }) => providedBy !== null)
    ? followed.flatMap(({ harnessInstanceId }) =>
        accounts.has(harnessInstanceId) ? [] : harnessInstanceId,
      )
    : [];

type SignedInAs = (id: HarnessInstanceId) => HarnessObservedConnection | undefined;
type AccountThere = Pick<
  HarnessInstanceRecord,
  | "cameFrom"
  | "config"
  | "driverKind"
  | "id"
  | "name"
  | "removedAt"
  | "sourceId"
  | "stateKind"
  | "wasSignedInAs"
>;

/** An engine's first account: its own sign-in on the computer, or the one with only its name. */
const isFirst = (account: Pick<FollowedAccount, "driverKind" | "name" | "stateKind">) =>
  account.stateKind === "ambient" || account.name === harnessDriverLabel(account.driverKind);

/**
 * Which account of a computer takes the place of each one that follows there, each its own: work
 * on a person's second account never runs on their first. What is certain is settled for all of
 * them before what is likely:
 *
 * 1. the one it took the place of before, or that took its place, also by way of others;
 * 2. the one the same person is signed in to on the same plan;
 * 3. for an engine's first account the first one there, unless somebody else is signed in to it.
 *
 * Only the first of these holds for accounts with different settings: another address is another
 * account.
 *
 * Null for one that has none and is to be added. One the person removed there is not added again:
 * it is absent, and what names it waits for them.
 */
export function counterpartAccounts<There extends AccountThere>(input: {
  readonly environmentId: EnvironmentId;
  readonly followed: readonly FollowedAccount[];
  /** Every account of every computer, removed ones too. */
  readonly known: readonly KnownAccount[];
  /** Those there, removed ones too. */
  readonly there: readonly There[];
  readonly signedInAs: SignedInAs;
}): ReadonlyMap<HarnessInstanceId, There | null> {
  const { environmentId, known, signedInAs, there } = input;
  const followed = input.followed.filter((former) => former.environmentId !== environmentId);
  const paired = (former: FollowedAccount, account: AccountThere) =>
    sameLine(
      known,
      { environmentId: former.environmentId, id: former.harnessInstanceId },
      { environmentId, id: account.id },
    );
  const samePerson = (former: FollowedAccount, account: AccountThere) => {
    const [before, now] = [signedInAs(former.harnessInstanceId), signedInAs(account.id)];
    return (
      isDeepStrictEqual(former.config, account.config) &&
      before?.accountLabel !== undefined &&
      before.accountLabel === now?.accountLabel &&
      before.billingLabel === now.billingLabel
    );
  };
  const bothFirst = (former: FollowedAccount, account: AccountThere) => {
    if (
      !isFirst(former) ||
      !isFirst(account) ||
      former.stateKind !== account.stateKind ||
      !isDeepStrictEqual(former.config, account.config) ||
      // Two that Opensteer keeps can have the same name on one computer.
      (account.stateKind === "isolated" && accountLine(known, account.id).length > 1)
    )
      return false;
    const [before, now] = [signedInAs(former.harnessInstanceId), signedInAs(account.id)];
    const differ = (a: string | null | undefined, b: string | null | undefined) =>
      !!a && !!b && a !== b;
    return (
      !differ(
        before?.accountLabel ?? former.wasSignedInAs,
        now?.accountLabel ?? account.wasSignedInAs,
      ) && !differ(before?.billingLabel, now?.billingLabel)
    );
  };
  const counterparts = new Map<HarnessInstanceId, There | null>();
  const taken = new Set<HarnessInstanceId>();
  for (const same of [paired, samePerson, bothFirst])
    for (const former of followed) {
      if (counterparts.has(former.harnessInstanceId)) continue;
      const account = there.find(
        (candidate) =>
          candidate.driverKind === former.driverKind &&
          candidate.sourceId === former.sourceId &&
          candidate.removedAt === null &&
          !taken.has(candidate.id) &&
          same(former, candidate),
      );
      if (!account) continue;
      taken.add(account.id);
      counterparts.set(former.harnessInstanceId, account);
    }
  for (const former of followed)
    if (
      !counterparts.has(former.harnessInstanceId) &&
      !there.some((account) => account.removedAt !== null && paired(former, account))
    )
      counterparts.set(former.harnessInstanceId, null);
  return counterparts;
}
