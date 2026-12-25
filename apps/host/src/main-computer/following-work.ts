import {
  OpensteerError,
  type EnvironmentId,
  type HarnessInstanceId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  continueAtMainComputer,
  followedAccounts,
  placeChoices,
  placeFollowingTasks,
  type FollowedAccount,
  type FollowingAccount,
  type OpensteerStore,
} from "@opensteer/database";
import type { PersonalCommitReaction } from "@opensteer/database/personal-mutation";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";

interface FollowingWorkOptions {
  readonly store: OpensteerStore;
  /** The boot of the computer connected for an environment now. */
  readonly connectedBoot: (environmentId: EnvironmentId) => string | null;
  /** The computer connected, and what engines it has are among its accounts. */
  readonly accountsKnown: (environmentId: EnvironmentId) => boolean;
  /** The computer has an account its Runner doesn't know yet. */
  readonly onAccountAdded: (environmentId: EnvironmentId) => void;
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
    const accounts =
      environmentId &&
      (await this.#accounts(environmentId, await followedAccounts(store.database, threadId)));
    if (!environmentId || !accounts || !accounts.has(task.harnessInstanceId))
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
      connectedBootId: this.#options.connectedBoot(task.environmentId),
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
    if (!environmentId) return;
    const accounts = await this.#accounts(environmentId, followed);
    await placeChoices(store.database, { environmentId, accounts });
    let after: ThreadId | null = null;
    do {
      const page: Awaited<ReturnType<typeof placeFollowingTasks>> = await placeFollowingTasks(
        store.database,
        { environmentId, accounts, after },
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
   * For each account its counterpart on the main computer: the one of the same engine from the
   * same provider, able to run or not, and one like it, to be signed in to, where there is none.
   * What runs a task is the person's choice, so nothing else takes its place.
   */
  #accounts(environmentId: EnvironmentId, followed: readonly FollowedAccount[]) {
    return this.#matching.run(() => this.#counterparts(environmentId, followed));
  }

  async #counterparts(
    environmentId: EnvironmentId,
    followed: readonly FollowedAccount[],
  ): Promise<ReadonlyMap<HarnessInstanceId, FollowingAccount>> {
    const { accountsKnown, onAccountAdded, store } = this.#options;
    const there = [...(await store.listHarnessInstances({ environmentIds: [environmentId] }))].sort(
      (a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.isDefault) - Number(a.isDefault),
    );
    const accounts = new Map<HarnessInstanceId, FollowingAccount>();
    for (const { harnessInstanceId, driverKind, sourceId } of followed) {
      const engine = there.filter((account) => account.driverKind === driverKind);
      let counterpart = engine.find((account) => account.sourceId === sourceId);
      if (!counterpart) {
        const former =
          accountsKnown(environmentId) && (await store.getHarnessInstance(harnessInstanceId));
        if (!former) continue;
        // Its settings come along. Its sign-in stays on the computer it was made on.
        counterpart = await store.createHarnessInstance({
          accentColor: former.accentColor ?? null,
          config: former.config,
          driverKind: former.driverKind,
          environmentId,
          name: former.name,
          sourceId,
          stateKind: engine.some(({ stateKind }) => stateKind === "ambient")
            ? "isolated"
            : former.stateKind,
        });
        there.push(counterpart);
        onAccountAdded(environmentId);
      }
      accounts.set(harnessInstanceId, { harnessInstanceId: counterpart.id });
    }
    return accounts;
  }
}
