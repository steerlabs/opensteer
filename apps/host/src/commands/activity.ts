import type {
  AgentCommandActivity,
  CommandAgentStatus,
  RequestResponse,
  ThreadId,
  UserId,
} from "@opensteer/core";
import { outsideName } from "@opensteer/shared/outsideName";
import {
  taskStopped,
  AgentOperationPageSchema,
  CommandRequestPartSchema,
  commandAgentStatus,
} from "@opensteer/core";
import {
  commandRequestState,
  threadLatestRunStatus,
  threadQueuedForAgent,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  commandTable,
  type Command,
  type CommandResource,
  type CommandType,
} from "@opensteer/protocol/command-table";
import {
  commandAskedWords,
  commandDoneWords,
  commandTitles,
} from "@opensteer/protocol/command-words";
import { sql, type Kysely } from "kysely";

/** Whose activity: one connection's, or one task's. */
export type CommandActivityOf =
  | { readonly connectionId: string; readonly threadId?: never }
  | { readonly threadId: ThreadId; readonly connectionId?: never };

/** The span of a page of operations: older than `before`, and no older than `since`. */
export interface CommandActivitySpan {
  readonly before?: { readonly createdAt: Date; readonly id: string } | undefined;
  readonly since?: Date | undefined;
}

const pageLimit = 100;
const sentenceLimit = 600;

/**
 * A row of the activity: the person's list of statuses, or for an agent, an ask's one value-free
 * status (`commandAgentStatus`) as every agent surface reads it.
 */
export type CommandActivityEntry = Omit<AgentCommandActivity, "status"> & {
  readonly status: AgentCommandActivity["status"] | CommandAgentStatus;
};

/**
 * The commands an agent sent through the door, as the person's activity shows them beside its
 * operations (C5): the door's own records, read as a second source. A command that ran at once
 * is its ledger row; one that asked is its Request, asked, then approved or ended. Each says,
 * in the Home's words, who sent it and from which task.
 */
interface ActivityNaming {
  name(resource: CommandResource, owner: UserId): Promise<string | null>;
}
type ActivityInput = { readonly userId: UserId } & CommandActivityOf & CommandActivitySpan;
interface ActivityAgent {
  readonly reaches: (command: Command) => Promise<boolean>;
}

interface RunningAsk {
  readonly id: string;
  readonly command: unknown;
}
interface CommandActivityPage<Entry> {
  readonly entries: readonly Entry[];
  readonly runningRows: readonly RunningAsk[];
}

/** Repair lost receipts for asks on the page, after its read has released any transaction. */
export async function reconcileCommandActivity<Entry>(
  read: () => Promise<CommandActivityPage<Entry>>,
  requests?: { reconcileShown(rows: readonly RunningAsk[]): Promise<void> },
): Promise<readonly Entry[]> {
  const page = await read();
  if (!requests || !page.runningRows.length) return page.entries;
  await requests.reconcileShown(page.runningRows);
  return (await read()).entries;
}

/** The person's activity: its own list of statuses. */
export async function commandActivity(
  database: Kysely<DatabaseSchema>,
  naming: ActivityNaming,
  input: ActivityInput,
): Promise<CommandActivityPage<AgentCommandActivity>>;
/** An agent's activity: an ask reads its one value-free status. */
export async function commandActivity(
  database: Kysely<DatabaseSchema>,
  naming: ActivityNaming,
  input: ActivityInput,
  agent: ActivityAgent,
): Promise<CommandActivityPage<CommandActivityEntry>>;
export async function commandActivity(
  database: Kysely<DatabaseSchema>,
  naming: ActivityNaming,
  input: ActivityInput,
  /**
   * The page as an agent reads it (rule 5): no name is looked up and no Home sentence is shown
   * (a row reads as its command's type and status), and a row is there only while the caller
   * still reaches its command now.
   */
  agent?: ActivityAgent,
): Promise<CommandActivityPage<CommandActivityEntry>> {
  const callerKey = sql<string>`commands.authority_source->>'callerKey'`;
  let ledger = database
    .selectFrom("commands")
    .select(["commands.id", "commands.type", "commands.payload", "commands.status"])
    .select(["commands.createdAt", "commands.threadId"])
    .where("commands.requestedBy", "=", input.userId)
    // What the person approved stands here as their answer to its request.
    .where("commands.idempotencyKey", "not like", "command-request:%");
  const kind = sql<string>`commands.authority_source->>'kind'`;
  if (input.connectionId) {
    const key = `connection:${input.connectionId}`;
    ledger = ledger.where((eb) =>
      eb.or([
        eb.and([eb(kind, "in", agent ? ["mcp"] : ["mcp", "personal"]), eb(callerKey, "=", key)]),
        ...(!agent
          ? [
              eb.and([
                eb(kind, "=", "connection"),
                eb(
                  sql<string>`commands.authority_source->>'connectionId'`,
                  "=",
                  input.connectionId!,
                ),
                eb("commands.type", "like", "thread.%"),
                // Older queue receipts copied the input's sender, whoever changed it.
                eb("commands.type", "not like", "thread.input.%"),
              ]),
            ]
          : []),
      ]),
    );
  } else {
    ledger = ledger.where(kind, "=", "mcp").where(
      callerKey,
      "in",
      database
        .selectFrom("runs")
        .select(sql<string>`'run:' || runs.id`.as("key"))
        .where("runs.threadId", "=", input.threadId!),
    );
  }
  if (input.before) ledger = ledger.where("commands.createdAt", "<", input.before.createdAt);
  if (input.since) ledger = ledger.where("commands.createdAt", ">=", input.since);
  let asks = database
    .selectFrom("requests")
    .where("requestedBy", "=", input.userId)
    .where("command", "is not", null);
  asks = input.connectionId
    ? asks.where(sql<string>`command->'proposer'->>'key'`, "=", `connection:${input.connectionId}`)
    : asks.where("originatingThreadId", "=", input.threadId!);
  if (input.before) asks = asks.where("createdAt", "<", input.before.createdAt);
  if (input.since) asks = asks.where("createdAt", ">=", input.since);
  // A task's first message shares the start receipt's key. Only the input's own
  // source identifies who sent it. The task's lineage includes the person's messages too.
  let messages = database
    .selectFrom("threadInputs as i")
    .innerJoin("messages as message", "message.id", "i.messageId")
    .leftJoin("commands as start", (join) =>
      join
        .onRef("start.threadId", "=", "i.threadId")
        .onRef("start.requestedBy", "=", "i.requestedBy")
        .onRef("start.idempotencyKey", "=", "i.idempotencyKey")
        .on("start.type", "=", "thread.start"),
    )
    .select(["i.messageId as id", "i.threadId", "i.createdAt", "start.type", "start.id as startId"])
    .where("i.requestedBy", "=", input.userId)
    .where("i.idempotencyKey", "not like", "command-request:%")
    .where("i.state", "!=", "cancelled")
    .where(sql<string>`message.author->>'kind'`, "=", "connection")
    .where(sql<string>`i.authority_source->>'kind'`, "=", "connection")
    .where(sql<string>`i.authority_source->>'connectionId'`, "=", input.connectionId ?? "");
  if (input.before) messages = messages.where("i.createdAt", "<", input.before.createdAt);
  if (input.since) messages = messages.where("i.createdAt", ">=", input.since);
  const [commands, asked, sent] = await Promise.all([
    ledger.orderBy("commands.createdAt", "desc").limit(pageLimit).execute(),
    asks
      .select(["id", "status", "command", "createdAt", "response"])
      .orderBy("createdAt", "desc")
      .limit(pageLimit)
      .execute(),
    !agent && input.connectionId
      ? messages.orderBy("i.createdAt", "desc").limit(pageLimit).execute()
      : [],
  ]);
  // A start with a message is that message, not its receipt as well.
  const starts = new Set(sent.map(({ startId }) => startId));
  const done = [
    ...commands.filter(({ id }) => !starts.has(id)),
    ...sent.map((row) => ({
      ...row,
      type: row.type ?? "thread.sendMessage",
      status: "succeeded" as const,
      payload: { threadId: row.threadId },
    })),
  ];

  // Who sent what ran at once: the connection by its own name, or the engine of the task's Run.
  const sender = done.length ? await senderOf(database, input) : null;
  const names = new Map<string, Promise<string | null>>();
  const named = (command: Command, type: CommandType) => {
    try {
      const resource = (commandTable[type].governs as (c: Command) => CommandResource)(command);
      const key = `${resource.kind}:${resource.id ?? ""}`;
      if (!names.has(key)) names.set(key, naming.name(resource, input.userId));
      return names.get(key)!;
    } catch {
      return Promise.resolve(null);
    }
  };

  // A start governs its parent. The ledger's thread is the task it actually made.
  const tasks = new Map<string, NonNullable<AgentCommandActivity["task"]>>();
  const taskIds =
    !agent && input.connectionId
      ? [
          ...done.flatMap(({ threadId }) => (threadId ? [threadId] : [])),
          ...asked.flatMap(({ command }) => {
            const part = CommandRequestPartSchema.safeParse(command).data;
            return part && typeof part.command.threadId === "string"
              ? [part.command.threadId as ThreadId]
              : [];
          }),
        ]
      : [];
  if (taskIds.length) {
    const rows = await database
      .selectFrom("threads")
      .select([
        "id",
        "title",
        "inputQueuePaused",
        "status",
        threadQueuedForAgent.as("queuedForAgent"),
        threadLatestRunStatus.as("latestRunStatus"),
      ])
      .where("createdBy", "=", input.userId)
      .where("id", "in", taskIds)
      .execute();
    for (const { id, title, queuedForAgent, ...task } of rows) {
      const name = outsideName(title, 255);
      const stopped = taskStopped({ ...task, queuedForAgent });
      if (name)
        tasks.set(id, {
          id,
          title: name,
          ...(queuedForAgent ? { queuedForAgent: outsideName(queuedForAgent, 120) } : {}),
          ...(stopped ? { stopped } : {}),
        });
    }
  }
  const entries: CommandActivityEntry[] = [];
  for (const row of done) {
    if (!Object.hasOwn(commandTable, row.type)) continue;
    const type = row.type as CommandType;
    // The ledger keeps the command's input as `request` beside its result.
    const payload = (row.payload ?? {}) as {
      readonly request?: unknown;
      resultSummary?: { page?: unknown; agentReason?: string; profileName?: string };
    };
    const summary =
      !agent && (type === "tab.open" || type === "tab.close") ? payload.resultSummary : undefined;
    const page = AgentOperationPageSchema.safeParse(summary?.page).data;
    const agentReason =
      typeof summary?.agentReason === "string" && outsideName(summary.agentReason, 2_000);
    const browserName =
      typeof summary?.profileName === "string" && outsideName(summary.profileName, 255);
    const task = row.threadId && tasks.get(row.threadId);
    const input =
      payload.request && typeof payload.request === "object" ? payload.request : payload;
    const command = { ...(input as object), type } as Command;
    if (agent && !(await agent.reaches(command))) continue;
    const what = agent
      ? null
      : page
        ? browserName || null
        : task
          ? task.title
          : await named(command, type);
    entries.push({
      id: row.id,
      type,
      ...(task ? { task } : {}),
      ...(page ? { page } : {}),
      ...(browserName ? { browserName } : {}),
      ...(agentReason ? { agentReason } : {}),
      sentence: agent ? type : sentence(sender, commandDoneWords(command), what),
      status:
        row.status === "succeeded"
          ? "done"
          : row.status === "failed"
            ? "failed"
            : row.status === "unknown"
              ? "unknown"
              : "running",
      outcome: null,
      requestId: null,
      createdAt: row.createdAt.toISOString(),
    });
  }
  const running = new Map<string, RunningAsk>();
  for (const row of asked) {
    const part = CommandRequestPartSchema.safeParse(row.command);
    if (!part.success || !Object.hasOwn(commandTable, part.data.type)) continue;
    const type = part.data.type as CommandType;
    // The Home's own sentence on the card, "<title>: <name>", gives the name it used then.
    const title = commandTitles[type];
    const stored = part.data.sentence ?? "";
    const what = stored.startsWith(`${title}: `) ? stored.slice(title.length + 2) : null;
    const state = commandRequestState(row);
    if (agent && !(await agent.reaches({ ...part.data.command, type } as Command))) continue;
    const task =
      typeof part.data.command.threadId === "string" && tasks.get(part.data.command.threadId);
    const agentReason =
      !agent && part.data.agentReason && outsideName(part.data.agentReason, 2_000);
    if (part.data.outcome?.status === "running") running.set(row.id, row);
    entries.push({
      id: row.id,
      type,
      ...(task ? { task } : {}),
      ...(agentReason ? { agentReason } : {}),
      sentence: agent
        ? type
        : sentence(
            {
              name: part.data.proposer.name,
              // A connected agent is named by its own name: its direct-work task is only where it asks.
              taskTitle:
                part.data.proposer.kind === "connection" ? null : part.data.proposer.taskTitle,
            },
            commandAskedWords({ ...part.data.command, type } as Command),
            what,
          ),
      // An agent reads an ask's one value-free status, as on every agent surface: the person's
      // own answers stay distinct. The person's activity keeps its own list.
      status: agent
        ? row.status === "withdrawn"
          ? "withdrawn"
          : commandAgentStatus({
              status: row.status,
              response: (row.response ?? null) as RequestResponse | null,
              command: part.data,
            })
        : !state
          ? "asked"
          : state.status === "answered"
            ? "approved"
            : state.status === "done-by-person"
              ? "done"
              : state.status === "person-says-done"
                ? "closed"
                : state.status,
      outcome:
        state?.status === "answered"
          ? (state.outcome.status as NonNullable<AgentCommandActivity["outcome"]>)
          : null,
      requestId: row.id,
      createdAt: row.createdAt.toISOString(),
    });
  }
  const page = entries
    .sort((a, b) =>
      a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
    )
    .slice(0, pageLimit);
  return {
    entries: page,
    runningRows: running.size
      ? page.flatMap(({ requestId }) => {
          const row = requestId === null ? undefined : running.get(requestId);
          return row ? [row] : [];
        })
      : [],
  };
}

interface Sender {
  readonly name: string;
  readonly taskTitle: string | null;
}

/** "Claude Code, from the task “Tidy up”, renamed a task: “Notes”". */
function sentence(sender: Sender | null, words: string, what: string | null): string {
  const who = sender
    ? sender.taskTitle
      ? `${sender.name}, from the task “${sender.taskTitle}”,`
      : sender.name
    : "An agent";
  const said = `${who} ${words}${what ? `: ${what}` : ""}`;
  return said.length > sentenceLimit ? `${said.slice(0, sentenceLimit - 1)}…` : said;
}

async function senderOf(
  database: Kysely<DatabaseSchema>,
  input: CommandActivityOf & { readonly userId: UserId },
): Promise<Sender> {
  if (input.connectionId) {
    const connection = await database
      .selectFrom("agentConnections")
      .select("label")
      .where("id", "=", input.connectionId)
      .where("userId", "=", input.userId)
      .executeTakeFirst();
    return { name: connection?.label ?? "A connected agent", taskTitle: null };
  }
  const task = await database
    .selectFrom("threads")
    .leftJoin("harnessInstances", "harnessInstances.id", "threads.harnessInstanceId")
    .select(["threads.title", "harnessInstances.name"])
    .where("threads.id", "=", input.threadId!)
    .executeTakeFirst();
  return { name: task?.name ?? "An agent", taskTitle: task?.title ?? null };
}
