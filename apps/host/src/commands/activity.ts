import type {
  AgentCommandActivity,
  CommandAgentStatus,
  RequestResponse,
  ThreadId,
  UserId,
} from "@opensteer/core";
import { CommandRequestPartSchema, commandAgentStatus } from "@opensteer/core";
import { commandRequestState, type DatabaseSchema } from "@opensteer/database";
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
    .select(["commands.createdAt", callerKey.as("callerKey")])
    .where("commands.requestedBy", "=", input.userId)
    // What the person approved stands here as their answer to its request.
    .where("commands.idempotencyKey", "not like", "command-request:%")
    .where(sql<string>`commands.authority_source->>'kind'`, "=", "mcp");
  ledger = input.connectionId
    ? ledger.where(callerKey, "=", `connection:${input.connectionId}`)
    : ledger.where(
        callerKey,
        "in",
        database
          .selectFrom("runs")
          .select(sql<string>`'run:' || runs.id`.as("key"))
          .where("runs.threadId", "=", input.threadId!),
      );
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
  const [done, asked] = await Promise.all([
    ledger.orderBy("commands.createdAt", "desc").limit(pageLimit).execute(),
    asks
      .select(["id", "status", "command", "createdAt", "response"])
      .orderBy("createdAt", "desc")
      .limit(pageLimit)
      .execute(),
  ]);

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

  const entries: CommandActivityEntry[] = [];
  for (const row of done) {
    if (!Object.hasOwn(commandTable, row.type)) continue;
    const type = row.type as CommandType;
    // The ledger keeps the command's input as `request` beside its result.
    const payload = (row.payload ?? {}) as { readonly request?: unknown };
    const input =
      payload.request && typeof payload.request === "object" ? payload.request : payload;
    const command = { ...(input as object), type } as Command;
    if (agent && !(await agent.reaches(command))) continue;
    const what = agent ? null : await named(command, type);
    entries.push({
      id: row.id,
      type,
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
    if (part.data.outcome?.status === "running") running.set(row.id, row);
    entries.push({
      id: row.id,
      type,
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
