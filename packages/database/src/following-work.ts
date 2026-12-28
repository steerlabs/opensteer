import {
  isAbsoluteThreadFolder,
  ExecutionPreferencesSchema,
  nonTerminalRunStatuses,
  OpensteerError,
  sameExecutionChoice,
  type EnvironmentId,
  type HarnessInstanceId,
  type HarnessInstanceStateKind,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { FollowingWork } from "@opensteer/protocol/personal-sync";
import { homeRelativePath } from "@opensteer/shared/homeRelativePath";
import { sql, type Kysely, type Transaction } from "kysely";
import { leftBehindNotices, stopLeftBehindInTransaction } from "./background-work-store.js";
import { commitPersonalMutation, wakeTriggerSchedules, wakeWatches } from "./personal-mutation.js";
import { lockThreadProjectionParents } from "./run-projection-locks.js";
import { beginConversationAnew, readConversationStart } from "./run-recovery.js";
import type { DatabaseSchema } from "./schema.js";
import { sidebarTaskSql } from "./sidebar-task.js";
import { personalSettings } from "./personal-settings-store.js";
import { jsonValue } from "./store-primitives.js";
import { enqueueThreadInputInTransaction, lockThreadInputIdempotency } from "./thread-inbox.js";
import { publishRunQueue, publishThreadSummary } from "./thread-status.js";
import { moveWatchActivation, watchEndUnconfirmed } from "./trigger-store.js";

/*
 * The person's work is on their main computer. When that changes, the tasks and automations of the
 * former one go on at the new one, in both directions alike:
 *
 * 1. The change marks them, before any Host starts on the moved database (`markFollowingTasks`).
 *    From then on nothing of them is handed to a computer (`taskFollowsMainComputer`): a schedule
 *    that comes due is queued once, and waits, and no computer starts a watch.
 * 2. The new main computer connects, and the Host places them there (`placeFollowingTasks`), what
 *    was queued included. A task's engine goes on with the task's messages: in a new conversation,
 *    or in the one it still has from the task's earlier time there.
 *
 * A task stays on its computer when it works in a folder outside Agent home, for its files are
 * there, and while its last Run there was never confirmed as stopped, nor a watch it was running.
 * The person can still have either go on at the main computer (`continueAtMainComputer`).
 */

/** Marks what follows the main computer away from `environmentIds`. Agent home is still the former one's. */
export async function markFollowingTasks(
  transaction: Transaction<DatabaseSchema>,
  environmentIds: readonly EnvironmentId[],
  formerAgentHome: string,
): Promise<void> {
  const tasks = await transaction
    .selectFrom("threads")
    .select(["id", "folder"])
    .where("environmentId", "in", environmentIds)
    .where("removedAt", "is", null)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const inFolders = new Map<string | null, ThreadId[]>();
  for (const { id, folder } of tasks) {
    const inside = folderInAgentHome(folder, formerAgentHome);
    if (inside === undefined) continue;
    const ids = inFolders.get(inside) ?? [];
    ids.push(id);
    inFolders.set(inside, ids);
  }
  for (const [folder, ids] of inFolders)
    for (let start = 0; start < ids.length; start += 1_000)
      await transaction
        .updateTable("threads")
        .set({ folder, followsMainComputer: true })
        .where("id", "in", ids.slice(start, start + 1_000))
        .execute();
}

/** The folder as Agent home keeps it wherever that is; undefined when it lies outside. */
function folderInAgentHome(folder: string | null, agentHome: string): string | null | undefined {
  if (folder === null || !isAbsoluteThreadFolder(folder)) return folder;
  const inside = homeRelativePath(agentHome, folder);
  return inside === null ? undefined : inside || null;
}

/** An account of the former main computer that following tasks, or the person's choices, name. */
export interface FollowedAccount {
  readonly harnessInstanceId: HarnessInstanceId;
  readonly environmentId: EnvironmentId;
  readonly config: unknown;
  readonly driverKind: string;
  readonly name: string;
  readonly sourceId: string;
  readonly stateKind: HarnessInstanceStateKind;
  readonly cameFrom: HarnessInstanceId | null;
  readonly wasSignedInAs: string | null;
  /** The company's key for it; null for one of the person's own. */
  readonly providedBy: string | null;
}

/** A choice that came along to a computer its account is not on (`keepComputerChoices`). */
const choiceCameAlong = sql<boolean>`harness_instances.removed_at is null and exists (
  select 1 from personal_settings,
    jsonb_array_elements(personal_settings.execution_preferences->'history') choice
  where choice->>'harnessInstanceId' = harness_instances.id
    and choice->>'environmentId' <> harness_instances.environment_id)`;

/** Agent home's settings.json names it for background work, or keeps it out of that. */
const namedInSettings = sql<boolean>`exists (
  select 1 from agent_home_settings
  where agent_home_settings.environment_id = harness_instances.environment_id
    and strpos(agent_home_settings.settings::text, harness_instances.id) > 0)`;

/**
 * A Run that goes on after it was cut off. It keeps the account it was working with, whichever the
 * task has by now; one that never started takes the task's as it is claimed.
 */
const wasCutOff = sql<boolean>`(runs.status = 'queued' and exists (
  select 1 from run_attempts
  where run_attempts.run_id = runs.id and run_attempts.binding_generation is not null))`;

/**
 * The accounts that following tasks, or one task, name: their own, those picked for a message that
 * waits and those of their cut-off Runs; those of the person's choices that follow; and with
 * following tasks every account the person added on that computer or named in settings.json. Empty
 * when nothing waits to be placed.
 */
export async function followedAccounts(
  database: Kysely<DatabaseSchema>,
  threadId?: ThreadId,
): Promise<readonly FollowedAccount[]> {
  const tasks = () =>
    database
      .selectFrom("threads")
      .where((eb) =>
        threadId === undefined
          ? eb("threads.followsMainComputer", "=", true)
          : eb("threads.id", "=", threadId),
      );
  return database
    .selectFrom("harnessInstances")
    .select(followedColumns)
    .where((eb) =>
      eb.or([
        eb("id", "in", tasks().select("threads.harnessInstanceId")),
        eb(
          "id",
          "in",
          tasks()
            .innerJoin("threadInputs", "threadInputs.threadId", "threads.id")
            .select(pickedAccount.as("id"))
            .where("threadInputs.state", "=", "pending")
            .where("threadInputs.execution", "is not", null),
        ),
        eb(
          "id",
          "in",
          tasks()
            .innerJoin("runs", "runs.threadId", "threads.id")
            .select("runs.harnessInstanceId")
            .where(wasCutOff),
        ),
        ...(threadId === undefined
          ? [
              choiceCameAlong,
              eb.and([
                eb.or([eb("stateKind", "=", "isolated"), namedInSettings]),
                eb("removedAt", "is", null),
                eb("providedBy", "is", null),
                eb("environmentId", "in", tasks().select("threads.environmentId")),
              ]),
            ]
          : []),
      ]),
    )
    .orderBy("id")
    .execute();
}

const followedColumns = [
  "id as harnessInstanceId",
  "environmentId",
  "config",
  "driverKind",
  "name",
  "sourceId",
  "stateKind",
  "cameFrom",
  "wasSignedInAs",
  "providedBy",
] as const;

/**
 * Every account on the computer of `account`, itself included: each has a place of its own. One of
 * the company's counts also after it was taken back there, for the main computer has its own then.
 */
export function accountsBeside(
  database: Kysely<DatabaseSchema>,
  account: HarnessInstanceId,
): Promise<readonly FollowedAccount[]> {
  return database
    .selectFrom("harnessInstances")
    .select(followedColumns)
    .where("environmentId", "=", (eb) =>
      eb.selectFrom("harnessInstances as named").select("environmentId").where("id", "=", account),
    )
    .where((eb) =>
      eb.or([
        eb("removedAt", "is", null),
        eb.and([eb("id", "=", account), eb("providedBy", "is not", null)]),
      ]),
    )
    .orderBy("id")
    .execute();
}

/** The account a person picked for one message (`MessageExecution`). */
const pickedAccount = sql<HarnessInstanceId>`thread_inputs.execution->>'harnessInstanceId'`;

/** The account of the main computer a task goes on with, on the model it has. */
export interface FollowingAccount {
  readonly harnessInstanceId: HarnessInstanceId;
}

/**
 * What became of each account that was looked up (`followedAccounts`): its counterpart, or null for
 * one that has none. One that is not in here was not looked up.
 */
export type FollowingAccounts = ReadonlyMap<HarnessInstanceId, FollowingAccount | null>;

/** Names the account that takes the place of a former one in what the person chose. */
export async function placeChoices(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly environmentId: EnvironmentId;
    readonly accounts: FollowingAccounts;
  },
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    const row = await tx
      .selectFrom("personalSettings")
      .select("executionPreferences")
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const preferences = ExecutionPreferencesSchema.parse(row.executionPreferences);
    let placed = false;
    const history = preferences.history.map((choice) => {
      const account = input.accounts.get(choice.harnessInstanceId);
      if (choice.environmentId !== input.environmentId || !account) return choice;
      placed = true;
      return { ...choice, harnessInstanceId: account.harnessInstanceId };
    });
    if (!placed) return;
    await tx
      .updateTable("personalSettings")
      .set({
        executionPreferences: jsonValue({
          ...preferences,
          // The person may have chosen that account there before.
          history: history.filter(
            (choice, index) =>
              history.findIndex((other) => sameExecutionChoice(other, choice)) === index,
          ),
        }),
      })
      .execute();
    mutation.bumpResource("settings");
  });
}

const placedAtOnce = 100;

/**
 * Places the next following tasks after `after` on the main computer, `environmentId`, each on the
 * account its own maps to. Answers the last one looked at, null when there was none: those that
 * could not be placed yet keep their mark.
 */
export async function placeFollowingTasks(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly environmentId: EnvironmentId;
    readonly accounts: FollowingAccounts;
    readonly after: ThreadId | null;
  },
): Promise<{ readonly last: ThreadId | null; readonly placed: number }> {
  return commitPersonalMutation(database, async (tx) => {
    const candidates = await tx
      .selectFrom("threads")
      .select(["id", "environmentId", "harnessInstanceId", "unconfirmedStopRunId"])
      .where("followsMainComputer", "=", true)
      .$if(input.after !== null, (query) => query.where("id", ">", input.after!))
      .orderBy("id")
      .limit(placedAtOnce)
      .execute();
    const last = candidates.at(-1)?.id ?? null;
    const away = candidates.filter((task) => task.environmentId !== input.environmentId);
    if (away.some((task) => input.accounts.get(task.harnessInstanceId) === undefined))
      throw matchAgain("A task got another AI account just now. Try again.");
    const placed = await placeTasks(
      tx,
      input.environmentId,
      away.flatMap((task) => {
        const account = input.accounts.get(task.harnessInstanceId);
        return !task.unconfirmedStopRunId && account ? [{ threadId: task.id, account }] : [];
      }),
      input.accounts,
    );
    // The computer it is on became the main one again.
    const home = candidates.filter((task) => task.environmentId === input.environmentId);
    for (const { id } of home) {
      await tx
        .updateTable("threads")
        .set({ followsMainComputer: false })
        .where("id", "=", id)
        .execute();
      await publishRunQueue(tx, id);
    }
    if (home.length > 0) {
      await wakeTriggerSchedules(tx);
      await wakeWatches(tx, input.environmentId);
    }
    return { last, placed: placed + home.length };
  });
}

/**
 * The Runs of these tasks that go on after they were cut off, and had a conversation with their
 * engine on the computer they leave. One that never started gets its own as it is claimed.
 */
function cutOffRuns(tx: Transaction<DatabaseSchema>, threadIds: readonly ThreadId[]) {
  return tx
    .selectFrom("runs")
    .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
    .selectAll("runs")
    .where("runs.threadId", "in", threadIds)
    .where(wasCutOff)
    .whereRef("providerSessions.harnessInstanceId", "!=", "runs.harnessInstanceId")
    .orderBy("runs.id")
    .execute();
}

/**
 * Which of these tasks have a waiting message for an account without a counterpart that is another
 * owner's than the task's: the company's and not the person's own, or the other way round. It never
 * goes to the task's account, so they wait with it.
 *
 * Read where they are placed: for an account of a message that came since the matching, the
 * accounts are matched again.
 */
async function waitForAnotherOwner(
  tx: Transaction<DatabaseSchema>,
  threadIds: readonly ThreadId[],
  accounts: FollowingAccounts,
): Promise<readonly ThreadId[]> {
  const messages = await tx
    .selectFrom("threadInputs")
    .innerJoin("harnessInstances as picked", (join) => join.on("picked.id", "=", pickedAccount))
    .innerJoin("threads", "threads.id", "threadInputs.threadId")
    .innerJoin("harnessInstances as own", "own.id", "threads.harnessInstanceId")
    .select([
      "threadInputs.threadId",
      "picked.id as account",
      sql<boolean>`picked.provided_by is distinct from own.provided_by`.as("anotherOwner"),
    ])
    .where("threadInputs.threadId", "in", threadIds)
    .where("threadInputs.state", "=", "pending")
    .execute();
  if (messages.some(({ account }) => accounts.get(account) === undefined))
    throw matchAgain("This task got a message just now. Try again.");
  return messages.flatMap(({ account, anotherOwner, threadId }) =>
    anotherOwner && !accounts.get(account) ? threadId : [],
  );
}

/** What was matched is not true any more where the tasks are placed. */
const matchAgain = (message: string) =>
  new OpensteerError({ code: "conflict", message, retryable: true });

/**
 * Moves tasks onto the main computer, with what is queued in them. One that runs somewhere now, or
 * whose watch was never confirmed as ended there, is left as it is. Personal mutations are
 * serialized, so nothing starts or is queued meanwhile; rows are taken table by table in the lock
 * order.
 */
async function placeTasks(
  tx: Transaction<DatabaseSchema>,
  environmentId: EnvironmentId,
  placements: readonly { readonly threadId: ThreadId; readonly account: FollowingAccount }[],
  /**
   * Of every account the tasks, their messages and cut-off Runs name. A message without one goes
   * with its task, unless that is another owner's; a task with such a message or Run is left as it is.
   */
  accounts: FollowingAccounts,
  /** The person's own word for one task: out of a folder that stays, or past an unconfirmed stop. */
  leaving: {
    readonly folder?: true;
    readonly unconfirmedStop?: true;
    readonly unconfirmedWatch?: true;
  } = {},
): Promise<number> {
  if (placements.length === 0) return 0;
  const candidateIds = placements.map(({ threadId }) => threadId);
  const notices = await leftBehindNotices(tx, candidateIds);
  for (const notice of [...notices].sort((a, b) => (a.idempotencyKey < b.idempotencyKey ? -1 : 1)))
    await lockThreadInputIdempotency(tx, notice);
  const counterparts = [...accounts.values()].flatMap(
    (account) => account?.harnessInstanceId ?? [],
  );
  const lockedRuns = await tx
    .selectFrom("runs")
    .select(["id", "threadId", "status", "harnessInstanceId", wasCutOff.as("cutOff")])
    .where((eb) =>
      eb.or([
        eb.and([eb("threadId", "in", candidateIds), eb("status", "in", nonTerminalRunStatuses)]),
        ...(notices.length > 0
          ? [
              eb(
                "id",
                "in",
                notices.map(({ source }) => source.sourceRunId),
              ),
            ]
          : []),
      ]),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const unended: readonly string[] = nonTerminalRunStatuses;
  const runs = lockedRuns.filter(({ status }) => unended.includes(status));
  const occurrences = await tx
    .selectFrom("triggerOccurrences")
    .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
    .select(["triggerOccurrences.id", "triggerOccurrences.status", "triggers.anchorThreadId"])
    .where("triggers.anchorThreadId", "in", candidateIds)
    .where("triggerOccurrences.status", "in", ["pending", "running"])
    .orderBy("triggerOccurrences.id")
    .forNoKeyUpdate("triggerOccurrences")
    .execute();
  const environments = [
    ...new Set([
      environmentId,
      ...(
        await tx
          .selectFrom("threads")
          .select("environmentId")
          .where("id", "in", candidateIds)
          .execute()
      ).map((task) => task.environmentId),
    ]),
  ];
  await tx
    .selectFrom("executionEnvironments")
    .select("id")
    .where("id", "in", environments)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const available = new Set(
    (
      await tx
        .selectFrom("harnessInstances")
        .select("id")
        .where("id", "in", [...new Set(counterparts)])
        .where("environmentId", "=", environmentId)
        .where("removedAt", "is", null)
        .orderBy("id")
        .forShare()
        .execute()
    ).map(({ id }) => id),
  );
  // What names one that was removed since the matching goes to no other account by that.
  if (counterparts.some((id) => !available.has(id)))
    throw matchAgain("An AI account of your main computer was removed just now. Try again.");
  const watching = leaving.unconfirmedWatch
    ? []
    : await tx
        .selectFrom("triggerWatchActivations")
        .select("anchorThreadId")
        .distinct()
        .where("anchorThreadId", "in", candidateIds)
        .where("environmentId", "!=", environmentId)
        .where(watchEndUnconfirmed())
        .execute();
  const busy = new Set<ThreadId>([
    ...(await waitForAnotherOwner(tx, candidateIds, accounts)),
    ...watching.map(({ anchorThreadId }) => anchorThreadId),
    ...runs
      .filter((run) =>
        run.cutOff ? !accounts.get(run.harnessInstanceId) : run.status !== "queued",
      )
      .map(({ threadId }) => threadId),
    ...occurrences
      .filter(({ status }) => status !== "pending")
      .map(({ anchorThreadId }) => anchorThreadId),
  ]);
  const moving = placements
    .filter(({ threadId }) => !busy.has(threadId))
    .sort((a, b) => (a.threadId < b.threadId ? -1 : 1));
  if (moving.length === 0) return 0;
  const ids = moving.map(({ threadId }) => threadId);
  const now = new Date();
  await stopLeftBehindInTransaction(tx, ids);
  for (const { threadId, account } of moving)
    await tx
      .updateTable("threads")
      .set({
        environmentId,
        harnessInstanceId: account.harnessInstanceId,
        ...(leaving.folder ? { folder: null } : {}),
        ...(leaving.unconfirmedStop
          ? { unconfirmedStopRunId: null, runStartHoldReason: null }
          : {}),
        backgroundWork: null,
        followsMainComputer: false,
      })
      .where("id", "=", threadId)
      .execute();
  /** The counterpart of an account a Run or a message names, in a task that goes to `account`. */
  const counterpart = (named: HarnessInstanceId, account: FollowingAccount) =>
    accounts.get(named) ?? account;
  for (const { threadId, account } of moving)
    for (const run of runs.filter((queued) => queued.threadId === threadId))
      await tx
        .updateTable("runs")
        .set({
          environmentId,
          harnessInstanceId: counterpart(run.harnessInstanceId, account).harnessInstanceId,
          ...(leaving.unconfirmedStop ? { startHoldReason: null } : {}),
        })
        .where("id", "=", run.id)
        .execute();
  const cutOff = await cutOffRuns(tx, ids);
  const due = occurrences.filter((row) => ids.includes(row.anchorThreadId)).map(({ id }) => id);
  if (due.length > 0)
    await tx
      .updateTable("triggerOccurrences")
      .set({ environmentId, updatedAt: now })
      .where("id", "in", due)
      .execute();
  const watches = await tx
    .selectFrom("triggers")
    .select("id")
    .where("anchorThreadId", "in", ids)
    .where("kind", "=", "watch")
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (watches.length > 0)
    await tx
      .selectFrom("triggerWatchActivations")
      .select("id")
      .where(
        "triggerId",
        "in",
        watches.map(({ id }) => id),
      )
      .where("desired", "=", "active")
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  for (const { id } of watches) await moveWatchActivation(tx, id, environmentId, now);
  const told = notices.filter(({ threadId }) => ids.includes(threadId));
  await lockThreadProjectionParents(tx, {
    threadIds: [...told, ...cutOff].map(({ threadId }) => threadId),
    runIds: told.map(({ source }) => source.sourceRunId),
    doneWhenFinished: false,
  });
  // Each begins a conversation at the other computer, with the task's history.
  for (const run of cutOff) {
    const session = await tx
      .selectFrom("providerSessions")
      .selectAll()
      .where("id", "=", run.providerSessionId!)
      .where("active", "=", true)
      .executeTakeFirst();
    const start = session && (await readConversationStart(tx, run));
    if (start)
      await beginConversationAnew(tx, run, session, start, {
        bindingGeneration: session.bindingGeneration,
        harnessInstanceId: run.harnessInstanceId,
        now,
      });
  }
  const commands = await tx
    .selectFrom("commands")
    .select("id")
    .where("threadId", "in", ids)
    .where("status", "=", "pending")
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (commands.length > 0)
    await tx
      .updateTable("commands")
      .set({ environmentId, updatedAt: now })
      .where(
        "id",
        "in",
        commands.map(({ id }) => id),
      )
      .execute();
  const picked = await tx
    .selectFrom("threadInputs")
    .select(["messageId", "threadId", "execution"])
    .where("threadId", "in", ids)
    .where("state", "=", "pending")
    .where("execution", "is not", null)
    .orderBy("messageId")
    .forNoKeyUpdate()
    .execute();
  for (const { messageId, threadId, execution } of picked) {
    const { account } = moving.find((task) => task.threadId === threadId)!;
    const { harnessInstanceId } = counterpart(execution!.harnessInstanceId, account);
    await tx
      .updateTable("threadInputs")
      .set({ execution: jsonValue({ ...execution!, harnessInstanceId }) })
      .where("messageId", "=", messageId)
      .execute();
  }
  // In the same commit: whatever starts there first has read it.
  for (const notice of told)
    await enqueueThreadInputInTransaction(tx, notice).catch((error: unknown) => {
      // A task that was told already, or can take no more messages, goes on without it.
      if (
        !(error instanceof OpensteerError) ||
        !["conflict", "forbidden", "not_found", "resource_exhausted"].includes(error.code)
      )
        throw error;
    });
  for (const id of ids) {
    await publishRunQueue(tx, id);
    await publishThreadSummary(tx, id);
  }
  await wakeTriggerSchedules(tx);
  for (const id of environments) await wakeWatches(tx, id);
  return moving.length;
}

/**
 * The person has a task that stayed on another computer go on at the main one: in Agent home, for
 * a folder elsewhere is that computer's, and though its last Run or a watch there was never
 * confirmed as stopped. That Run keeps its unknown end, and the watch is stopped there as soon as
 * that computer is heard again. One it is seen to run now is the person's to stop first.
 */
export async function continueAtMainComputer(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId;
    /** For the accounts the task, its waiting messages and cut-off Runs name (`followedAccounts`). */
    readonly accounts: FollowingAccounts;
    /** The boot of the computer the task is on, while that is connected. */
    readonly connectedBootId: string | null;
  },
): Promise<void> {
  await commitPersonalMutation(database, async (tx) => {
    const task = await tx
      .selectFrom("threads")
      .select(["environmentId", "folder", "harnessInstanceId", "unconfirmedStopRunId"])
      .where("id", "=", input.threadId)
      .where("createdBy", "=", input.ownerId)
      .where("removedAt", "is", null)
      .executeTakeFirst();
    if (!task) throw new OpensteerError({ code: "not_found", message: "Task not found" });
    if (task.environmentId === input.environmentId) return;
    if (input.connectedBootId !== null) {
      const running = await tx
        .selectFrom("triggerWatchActivations")
        .select("id")
        .where("anchorThreadId", "=", input.threadId)
        .where("environmentId", "=", task.environmentId)
        .where("runnerBootId", "=", input.connectedBootId)
        .where("observed", "in", ["starting", "running", "backoff"])
        .limit(1)
        .executeTakeFirst();
      if (running)
        throw new OpensteerError({
          code: "conflict",
          message: "An automation of this task is running on that computer now. Pause it first.",
        });
    }
    if ((await waitForAnotherOwner(tx, [input.threadId], input.accounts)).length > 0)
      throw new OpensteerError({
        code: "conflict",
        message: "Your main computer has no AI account that can run this task yet.",
        retryable: true,
      });
    const working = await tx
      .selectFrom("runs")
      .select("harnessInstanceId")
      .where("threadId", "=", input.threadId)
      .where(wasCutOff)
      .execute();
    if (working.some(({ harnessInstanceId }) => !input.accounts.get(harnessInstanceId)))
      throw new OpensteerError({
        code: "conflict",
        message:
          "The agent in this task was working with an AI account that your main computer doesn't have. Stop it first, then continue.",
      });
    const account = input.accounts.get(task.harnessInstanceId);
    const placed = await placeTasks(
      tx,
      input.environmentId,
      account ? [{ threadId: input.threadId, account }] : [],
      input.accounts,
      {
        ...(task.folder !== null && isAbsoluteThreadFolder(task.folder) ? { folder: true } : {}),
        ...(task.unconfirmedStopRunId ? { unconfirmedStop: true } : {}),
        unconfirmedWatch: true,
      },
    );
    if (placed === 0)
      throw new OpensteerError({
        code: "conflict",
        message: "This task is working on that computer now. Stop it there first.",
      });
  });
}

const foldersShown = 5;

/** What a change of the main computer takes along, for the person to read before it. */
export async function followingWork(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<FollowingWork> {
  const { agentHome } = await personalSettings(database);
  const rows = await database
    .selectFrom("threads")
    .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
    .select([
      "threads.folder",
      sql<string>`count(*) filter (where ${sidebarTaskSql()} and threads.status <> 'archived')`.as(
        "tasks",
      ),
      sql<string>`coalesce(sum((select count(*) from triggers automation
        where automation.anchor_thread_id = threads.id and automation.status in ('active', 'paused'))), 0)`.as(
        "automations",
      ),
    ])
    .where("executionEnvironments.runnerId", "=", agentHome.computerId)
    .where("threads.createdBy", "=", ownerId)
    .where("threads.removedAt", "is", null)
    .groupBy("threads.folder")
    .orderBy("threads.folder")
    .execute();
  const moving = { tasks: 0, automations: 0 };
  const staying = { tasks: 0, automations: 0, folders: [] as string[] };
  for (const row of rows) {
    const stays = folderInAgentHome(row.folder, agentHome.path) === undefined;
    const counts = stays ? staying : moving;
    counts.tasks += Number(row.tasks);
    counts.automations += Number(row.automations);
    if (
      stays &&
      Number(row.tasks) + Number(row.automations) > 0 &&
      staying.folders.length < foldersShown
    )
      staying.folders.push(row.folder!);
  }
  return { ...moving, staying };
}
