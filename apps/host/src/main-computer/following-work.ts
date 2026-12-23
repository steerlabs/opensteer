import {
  catalogDefaultModelSelection,
  OpensteerError,
  type EnvironmentId,
  type HarnessInstanceId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  continueAtMainComputer,
  followedAccounts,
  leaveBackgroundWork,
  placeFollowingTasks,
  type FollowedAccount,
  type FollowingAccount,
  type OpensteerStore,
} from "@opensteer/database";
import type { PersonalCommitReaction } from "@opensteer/database/personal-mutation";
import { newTaskSelection } from "../agents/new-task-selection.js";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";

interface FollowingWorkOptions {
  readonly store: OpensteerStore;
  /** The boot of the computer connected for an environment now. */
  readonly connectedBoot: (environmentId: EnvironmentId) => string | null;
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
      (await this.#accounts(
        ownerId,
        environmentId,
        await followedAccounts(store.database, threadId),
      ));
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
    await leaveBackgroundWork(store.database);
  }

  async #place(): Promise<void> {
    const { store } = this.#options;
    const followed = await followedAccounts(store.database);
    if (followed.length === 0) {
      await leaveBackgroundWork(store.database);
      this.#settled = true;
      return;
    }
    const environmentId = await this.#mainEnvironment();
    if (!environmentId) return;
    const { ownerId } = await store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    const accounts = await this.#accounts(ownerId, environmentId, followed);
    let after: ThreadId | null = null;
    do {
      const page: Awaited<ReturnType<typeof placeFollowingTasks>> = await placeFollowingTasks(
        store.database,
        { environmentId, accounts, after },
      );
      after = page.last;
    } while (after !== null);
    await leaveBackgroundWork(store.database);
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
   * For each account its counterpart on the main computer: the same engine from the same provider,
   * signed in or not, with the task's own model; else the same engine with its default model; else
   * what a new task would start on there. One without any is absent.
   */
  async #accounts(
    ownerId: UserId,
    environmentId: EnvironmentId,
    followed: readonly FollowedAccount[],
  ): Promise<ReadonlyMap<HarnessInstanceId, FollowingAccount>> {
    const { store } = this.#options;
    const [harnesses, catalogs] = await Promise.all([
      store.listHarnessInstances({ environmentIds: [environmentId] }),
      store.listHarnessCatalogs([environmentId]),
    ]);
    const usable = harnesses
      .filter((harness) => harness.enabled && harness.removedAt === null)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    const accounts = new Map<HarnessInstanceId, FollowingAccount>();
    let otherwise: FollowingAccount | null | undefined;
    for (const account of followed) {
      const engines = usable.filter(({ driverKind }) => driverKind === account.driverKind);
      const same = engines.find(({ sourceId }) => sourceId === account.sourceId);
      if (same) {
        accounts.set(account.harnessInstanceId, { harnessInstanceId: same.id });
        continue;
      }
      const sameEngine = engines.flatMap(({ id }): FollowingAccount[] => {
        const catalog = catalogs.find((row) => row.harnessInstanceId === id)?.catalog ?? null;
        const modelSelection = catalogDefaultModelSelection(catalog);
        return modelSelection ? [{ harnessInstanceId: id, modelSelection }] : [];
      })[0];
      const chosen =
        sameEngine ?? (otherwise ??= await newTaskSelection(store, ownerId, environmentId));
      if (chosen)
        accounts.set(account.harnessInstanceId, {
          harnessInstanceId: chosen.harnessInstanceId,
          ...(chosen.modelSelection ? { modelSelection: chosen.modelSelection } : {}),
        });
    }
    return accounts;
  }
}
