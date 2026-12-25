import {
  AccountOwnerChanges,
  catalogDefaultModelSelection,
  OpensteerError,
  sameAccountOwner,
  type EnvironmentId,
  type HarnessInstanceId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  continueAtMainComputer,
  followedAccounts,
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

  /**
   * One task of the person's goes on at the main computer, wherever it was. `named` is the account
   * they were told of: a chat goes on with one of another owner only once they read which it is, so
   * without it, or with another one named, nothing moves and the refusal says it.
   */
  async continueTask(
    ownerId: UserId,
    threadId: ThreadId,
    named?: HarnessInstanceId,
  ): Promise<void> {
    const { store } = this.#options;
    const environmentId = await this.#mainEnvironment();
    const task = await store.getThreadForOwner(threadId, ownerId);
    if (!task) throw new OpensteerError({ code: "not_found", message: "Task not found" });
    const followed = await followedAccounts(store.database, threadId);
    const placement = environmentId && (await this.#accounts(ownerId, environmentId, followed));
    const account =
      placement &&
      (placement.accounts.get(task.harnessInstanceId) ??
        placement.others.get(task.harnessInstanceId));
    if (!environmentId || !account)
      throw new OpensteerError({
        code: "conflict",
        message: "Your main computer has no AI account that can run this task yet.",
        retryable: true,
      });
    const { accounts, others } = placement;
    // A message picked for an account without its like here goes with its task.
    const elsewhere = followed.filter(({ harnessInstanceId }) => others.has(harnessInstanceId));
    if (elsewhere.length > 0) {
      const { id, name, providedBy } = (await store.getHarnessInstance(account.harnessInstanceId))!;
      const byCompany = providedBy !== null;
      if (id !== named && elsewhere.some((from) => !sameAccountOwner(from, { providedBy }))) {
        const waiting = await store.database
          .selectFrom("threadInputs")
          .select("messageId")
          .where("threadId", "=", threadId)
          .where("state", "=", "pending")
          .limit(1)
          .executeTakeFirst();
        throw new AccountOwnerChanges({ id, name, byCompany }, waiting !== undefined);
      }
    }
    await continueAtMainComputer(store.database, {
      ownerId,
      threadId,
      environmentId,
      accounts: new Map([...accounts, [task.harnessInstanceId, account]]),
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
    const { ownerId } = await store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    await this.#options.companyAccounts();
    const { accounts, others } = await this.#accounts(ownerId, environmentId, followed);
    const staying = [...others.keys()];
    let after: ThreadId | null = null;
    do {
      const page: Awaited<ReturnType<typeof placeFollowingTasks>> = await placeFollowingTasks(
        store.database,
        { environmentId, accounts, staying, after },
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
   * For each account its counterpart on the main computer: the same engine from the same provider,
   * signed in or not, with the task's own model; else the same engine with its default model; else
   * what a new task would start on there. One without any is absent.
   *
   * The company's stands in only for the company's, and the person's own for their own. Otherwise a
   * chat of theirs would go to their company, or the company's to another provider, and nobody had
   * chosen that. What only an account of the other could take is in `others`, with that one.
   */
  async #accounts(
    ownerId: UserId,
    environmentId: EnvironmentId,
    followed: readonly FollowedAccount[],
  ): Promise<{
    readonly accounts: ReadonlyMap<HarnessInstanceId, FollowingAccount>;
    readonly others: ReadonlyMap<HarnessInstanceId, FollowingAccount>;
  }> {
    const { store } = this.#options;
    const [harnesses, catalogs] = await Promise.all([
      store.listHarnessInstances({ environmentIds: [environmentId] }),
      store.listHarnessCatalogs([environmentId]),
    ]);
    const usable = harnesses
      .filter((harness) => harness.enabled && harness.removedAt === null)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    const accounts = new Map<HarnessInstanceId, FollowingAccount>();
    const others = new Map<HarnessInstanceId, FollowingAccount>();
    /** The first of these with a model to run, and that model. */
    const ready = (among: typeof usable): FollowingAccount | undefined =>
      among.flatMap(({ id }): FollowingAccount[] => {
        const catalog = catalogs.find((row) => row.harnessInstanceId === id)?.catalog ?? null;
        const modelSelection = catalogDefaultModelSelection(catalog);
        return modelSelection ? [{ harnessInstanceId: id, modelSelection }] : [];
      })[0];
    let otherwise: FollowingAccount | null | undefined;
    for (const { driverKind, harnessInstanceId, providedBy, sourceId } of followed) {
      const alike = usable
        .filter((own) => sameAccountOwner(own, { providedBy }))
        .sort((a, b) => Number(b.providedBy === providedBy) - Number(a.providedBy === providedBy));
      const engines = alike.filter((own) => own.driverKind === driverKind);
      const same = engines.find((own) => own.sourceId === sourceId);
      if (same) {
        accounts.set(harnessInstanceId, { harnessInstanceId: same.id });
        continue;
      }
      const chosen =
        ready(engines) ?? (otherwise ??= await newTaskSelection(store, ownerId, environmentId));
      if (!chosen) continue;
      const own = alike.some(({ id }) => id === chosen.harnessInstanceId) ? chosen : ready(alike);
      const { modelSelection, ...account } = own ?? chosen;
      (own ? accounts : others).set(harnessInstanceId, {
        harnessInstanceId: account.harnessInstanceId,
        ...(modelSelection ? { modelSelection } : {}),
      });
    }
    return { accounts, others };
  }
}
