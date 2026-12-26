import { commitPersonalMutation, type PersonalMutation } from "./personal-mutation.js";
import {
  recordExecutionRunChange,
  publishExecutionInput,
  updateExecutionThread,
} from "./execution-changes.js";
import { beginPersonalRunFinish, readFinishChildren } from "./personal-run-state.js";
import { createHash } from "node:crypto";
import {
  answeredQuestion,
  answeredQuestionWithin,
  createId,
  runTerminationUnprovenCode,
  utf8Prefix,
  MessageContentSchema,
  messageContentMaxSerializedBytes,
  type ContentPart,
  type HarnessInstanceId,
  type RunFailure,
  type RunId,
  type RunAttemptId,
} from "@opensteer/core";
import { sql, type Selectable, type Transaction } from "kysely";
import { isConstraintViolation } from "./connection.js";
import { assignmentActivityEventsForRun } from "./assignment-store.js";
import {
  computeFreshSessionInitialContext,
  freshContextBoundary,
  sinceClear,
} from "./fresh-context.js";
import { moveTranscriptMessageToTail } from "./message-visibility.js";
import { endAttempt, type RunAttemptRow, type RunnerStatementAttempt } from "./run-attempts.js";
import { settleFinishChildren, finalizeRunTransaction } from "./run-finalization.js";
import { sqlPayloadFlag } from "./steer-delivery.js";
import { runMakesWayForMove, runWasStopped, type RevokedRunGrant } from "./run-grants.js";
import { lockRunProjectionRows, lockThreadProviderSession } from "./run-projection-locks.js";
import type { FinishIntent } from "./personal-state-schema.js";
import type { DatabaseSchema, RunRow } from "./schema.js";
import {
  jsonValue,
  lockThreadRow,
  systemPrincipalId,
  type ChannelLinks,
} from "./store-primitives.js";
import { lineageExecutionStanding } from "./execution-authority.js";
import { keptMessageSql, messageFromRow } from "./thread-row-mappers.js";
import { answersHeading, askedByItsAgent } from "./work-predicates.js";

/** A Run resumes on its own after up to this many crashes in `crashWindowMs`… */
const crashLimit = 3;
const crashWindowMs = 5 * 60_000;
/**
 * …and after up to this many recoveries of any kind in `recoveryWindowMs`, so
 * a Runner that keeps being stopped cannot resume a Run forever.
 */
const recoveryLimit = 10;
const recoveryWindowMs = 30 * 60_000;

/**
 * Whether `attempt`, which the Run is still bound to, was lost because it was asked to stop rather
 * than to a crash: Opensteer switches computers, or its Runner was to stop (an update, a quit, a
 * restart), which records its boot as stopping before it stops any work.
 */
async function lostToPlannedStop(
  transaction: Transaction<DatabaseSchema>,
  attempt: Pick<RunAttemptRow, "runId" | "runnerBootId" | "runnerId">,
): Promise<boolean> {
  if (await runMakesWayForMove(transaction, attempt.runId)) return true;
  if (attempt.runnerId === null || attempt.runnerBootId === null) return false;
  const runner = await transaction
    .selectFrom("runners")
    .select("id")
    .where("id", "=", attempt.runnerId)
    .where("stoppingBootId", "=", attempt.runnerBootId)
    .executeTakeFirst();
  return runner !== undefined;
}

const quotedInputs = 10;
// The person's answers are added when the note is handed out, so it keeps room for them.
const quotedAnswers = 10;
const answerQuoteBytes = 8 * 1_024;
const answersBytes = quotedAnswers * (answerQuoteBytes + 1_024);

/** The newest messages the Run's agent has taken in, oldest first, and no earlier note like this. */
async function deliveredInputs(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  limit: number,
) {
  const newest = await transaction
    .selectFrom("messages")
    .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
    .selectAll("messages")
    .where("threadInputs.runId", "=", runId)
    .where("threadInputs.state", "=", "delivered")
    .where("threadInputs.policy", "!=", "report")
    .where(sql<boolean>`messages.author->>'cause' is distinct from 'run-recovery'`)
    .orderBy("messages.sequence", "desc")
    .limit(limit)
    .execute();
  return newest.reverse();
}

/** The reply that ended the work before this Run, as far as the Run's conversation reaches. */
async function replyBefore(
  transaction: Transaction<DatabaseSchema>,
  run: Pick<RunRow, "runOrdinal" | "seedInputId" | "threadId">,
): Promise<string | undefined> {
  const boundary = await freshContextBoundary(transaction, run);
  const reply = await transaction
    .selectFrom("messages")
    .innerJoin("runs", "runs.id", "messages.runId")
    .selectAll("messages")
    .where("messages.threadId", "=", run.threadId)
    .where("messages.kind", "=", "assistant")
    .where("messages.published", "=", true)
    .where(keptMessageSql())
    .where("runs.runOrdinal", "<", run.runOrdinal)
    .$if(boundary !== null, (query) => query.where(sinceClear(boundary!)))
    .orderBy("messages.sequence", "desc")
    .limit(1)
    .executeTakeFirst();
  return (
    reply &&
    messageFromRow(reply)
      .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("")
  );
}

/**
 * A recovered Run is handed out: its note gets what the person answered until now. An answer may have
 * gone to a call that died with its computer, or be waiting to come as a message of its own after
 * this Run. It still comes if the Run never starts with this note, and so do a secret, a file, a
 * long answer, what does not fit here, and every answer from now on.
 */
export async function tellAnswersInNote(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<void> {
  const note = await transaction
    .selectFrom("messages")
    .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
    .select(["messages.id", "messages.content"])
    .where("threadInputs.runId", "=", runId)
    .where("threadInputs.state", "=", "claimed")
    .where(sql<string>`messages.author->>'cause'`, "=", "run-recovery")
    .orderBy("messages.sequence", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!note) return;
  const settled = await transaction
    .selectFrom("requests")
    .leftJoin("requestContinuations", "requestContinuations.requestId", "requests.id")
    .select(["requests.id", "requests.kind", "presentation", "response", "requests.status"])
    .select("requestContinuations.status as continuation")
    .where("originatingRunId", "=", runId)
    .where(askedByItsAgent())
    .where("requests.status", "in", ["fulfilled", "declined"])
    .orderBy("resolvedAt", "desc")
    .limit(quotedAnswers)
    .execute();
  const line = (request: (typeof settled)[number]) => {
    const title = utf8Prefix(request.presentation.title, 160);
    const told = `(Request ${request.id})`;
    if (request.status === "declined")
      return `- '${title}' was dismissed without an answer. ${told}`;
    const question = answeredQuestion(request);
    const quoted = question && answeredQuestionWithin(question, answerQuoteBytes);
    const more =
      quoted?.truncated || question?.answers.some(({ attachments }) => attachments?.length);
    if ((!quoted || more) && request.continuation === "waiting")
      return `- '${title}' was answered. The answer comes to you as a message of its own once this turn is over.`;
    if (!quoted)
      return `- '${title}' was answered with a secret, which is not repeated here. Ask again if you do not have it.`;
    const answers = quoted.answers.map(({ prompt, answer }) => `${prompt} ${answer.join(", ")}`);
    return `- '${title}' was answered: ${answers.join("; ")} ${more ? "(there is more, such as files: read it with opensteer_task_read)" : told}`;
  };
  // Handed out before: it was told then what had been answered then.
  const [facts, ...rest] = MessageContentSchema.parse(note.content).filter(
    (part) => part.type !== "text" || !part.text.startsWith(answersHeading),
  );
  let content: ContentPart[] | undefined;
  const lines: string[] = [];
  for (const request of settled) {
    lines.unshift(line(request));
    const text = [answersHeading, ...lines].join("\n");
    const fitting = MessageContentSchema.safeParse([facts!, { type: "text", text }, ...rest]);
    if (!fitting.success) break;
    content = fitting.data;
  }
  if (!content) return;
  await transaction
    .updateTable("messages")
    .set({ content: jsonValue(content) })
    .where("id", "=", note.id)
    .execute();
}

/** What the Home saw the agent do last, for one whose own conversation may have lost its end. */
async function lastSeen(
  transaction: Transaction<DatabaseSchema>,
  run: Pick<RunRow, "id" | "runOrdinal" | "seedInputId" | "threadId">,
): Promise<string> {
  const said = await replyBefore(transaction, run);
  // A call that started something in the background ended at once. What it started did not.
  const behind = (status: "running" | "ended") =>
    sql<boolean>`exists (select from execution_nodes node where node.run_id = tool_calls.run_id
      and node.origin_call_id = tool_calls.call_id
      and ${status === "running" ? sql`node.status = 'running'` : sql`node.status <> 'completed'`})`;
  const ended = await transaction
    .selectFrom("toolCalls")
    .select(["isError", "step", "tool", behind("ended").as("cutOff")])
    .select(sql<string | null>`left(arguments::text, 400)`.as("argumentPreview"))
    .where("runId", "=", run.id)
    .where("nodeId", "is", null)
    .where("status", "=", "completed")
    // The note names it already, among what was running.
    .where((expression) => expression.not(behind("running")))
    .orderBy("completionOrder", "desc")
    .limit(10)
    .execute();
  return [
    "The end of your conversation may be gone. Opensteer saw this happen:",
    ...(said ? [`- You had finished the work before this one with: ${utf8Prefix(said, 600)}`] : []),
    ...(ended.length ? [] : ["- No step of the present work had finished."]),
    ...ended.reverse().map(
      (call) =>
        // "Finished" only what was seen to end well. An orderly stop ends a running command with an
        // error, and it may have had its effect by then.
        `- ${call.step.result?.declined ? "Declined in the present work" : call.isError || call.cutOff ? "Failed or was cut off in the present work, unknown whether it took effect" : "Finished in the present work"}: ${utf8Prefix(call.tool?.name ?? "Tool", 80)} ${utf8Prefix(call.argumentPreview ?? "", 300)}`,
    ),
    ...(ended.length === 10
      ? ["- Read earlier steps with opensteer_task_read view activity."]
      : []),
  ].join("\n");
}

/** A Home that was brought back from a copy: older than the world it goes on in. */
export interface RestoredHome {
  /** The last moment the copy knows of, where the Home records one. */
  readonly from: Date | null;
  readonly at: Date;
}

/** The key of the note with which a Run goes on after a restore. */
export function restoredRunNoteKey(attemptId: string) {
  return `restored-run:${attemptId}`;
}

/** What an agent has to know of the gap, and nothing it must not do. */
export function restoredHomeNotice({ from, at }: RestoredHome): string {
  const when = (time: Date) => `${time.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `This Opensteer was brought back to its state of ${from ? `about ${when(from)}` : "an earlier time"}. Anything done between then and ${when(at)} is not in what it shows you, including messages and mails you may have sent. Your own files and conversation may know more.`;
}

export async function recoverLostRunTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly failure: RunFailure;
    readonly links: ChannelLinks;
    /** Nothing shows that what the Run left on its computer has ended. */
    readonly mayStillRun: boolean;
    readonly now: Date;
    readonly runId: RunId;
    readonly statement?: FinishIntent["statement"];
    readonly restored?: RestoredHome;
    /** It was stopped in good order so that Opensteer can switch computers. */
    readonly forMove?: boolean;
  },
): Promise<{
  readonly status: "recovered" | "terminal" | "unchanged";

  readonly revokedGrants: readonly RevokedRunGrant[];
}> {
  const messageId = createId("message");
  const run = await transaction
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", input.runId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if (run.finishIntent || !["starting", "running", "waiting"].includes(run.status)) {
    return {
      status: "unchanged",

      revokedGrants: [],
    };
  }
  await lockThreadRow(transaction, run.threadId);
  // Read under the Thread lock: the recovery message takes its next sequence.
  const thread = await transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", run.threadId)
    .executeTakeFirstOrThrow();
  const session = await lockThreadProviderSession(transaction, run.threadId, run.providerSessionId);
  if (!session) throw new Error("Run's provider session is missing");
  const current = await transaction
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", run.id)
    .where("status", "=", "current")
    .limit(1)
    .executeTakeFirst();
  const lost = await transaction
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", run.id)
    .where("bindingGeneration", "=", run.bindingGeneration)
    .limit(1)
    .executeTakeFirst();
  const fail = async (
    status: "failed" | "interrupted",
    failure: RunFailure | "lease-lost" = input.failure,
  ) => {
    await finalizeRunTransaction(transaction, {
      completedAt: input.now,
      ...(failure === "lease-lost" ? { interruptedCause: failure } : { failure }),
      links: input.links,
      mayStillRun: input.mayStillRun,
      queuedInputCancellation: "seed-input",
      requestCancellationReason: "process-lost",
      runId: run.id,
      source: "host",
      status,
      ...(input.statement ? { statement: input.statement } : {}),
    });
    return { status: "terminal" as const, revokedGrants: [] };
  };
  if (run.voiceSessionId || run.maintenance) return fail("failed");
  if (await runWasStopped(transaction, run.id)) return fail("interrupted");
  // Do not recover a background Run that was already silent past its inactivity deadline.
  if (
    run.phase === "background" &&
    run.backgroundDeadlineAt &&
    run.backgroundDeadlineAt <= input.now
  ) {
    return fail("interrupted");
  }
  const standing = await lineageExecutionStanding(transaction, {
    threadId: run.threadId,
    userId: run.requestedBy,
    agentConnectionId: run.connectionId ?? thread.originConnectionId,
  });
  if (standing.kind === "held") {
    return fail("failed", {
      code: runTerminationUnprovenCode,
      message:
        "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
      retryable: false,
      status: "failed",
    });
  }
  if (standing.kind !== "admitted") {
    return fail("failed", {
      code: "task_access_revoked",
      message: "Task execution authority ended before the Run reached a terminal event",
      retryable: false,
      status: "failed",
    });
  }
  // Without a reference its conversation never began, or was lost before the Home heard of it. The
  // next attempt begins one with the task's history, and the note says what nobody confirmed.
  if (!current || !lost) return fail("failed");
  // Restarts someone asked for (an update, a quit) do not count as crashes, but
  // every recovery counts toward the overall limit.
  const plannedStop = await lostToPlannedStop(transaction, lost);
  const recentRecoveries = await transaction
    .selectFrom("runAttempts")
    .select(["afterPlannedStop", "startedAt"])
    .where("runId", "=", run.id)
    .where(sql<boolean>`reason = 'recovery'`)
    .where("startedAt", ">=", new Date(input.now.getTime() - recoveryWindowMs))
    .orderBy("startedAt", "desc")
    .limit(recoveryLimit)
    .execute();
  const crashSince = input.now.getTime() - crashWindowMs;
  const recentCrashes = recentRecoveries.filter(
    (attempt) => !attempt.afterPlannedStop && attempt.startedAt.getTime() >= crashSince,
  ).length;
  if (recentRecoveries.length >= recoveryLimit || (!plannedStop && recentCrashes >= crashLimit)) {
    return fail("failed", {
      ...input.failure,
      message:
        "This task was interrupted too many times in a short while, so Opensteer stopped resuming it. Send a message to continue.",
    });
  }
  const children = await readFinishChildren(transaction, run.id);
  const replacement = children.hasMore
    ? null
    : await prepareRunReplacement(transaction, run, lost.id, "recovery");
  if (replacement === "refused") return fail("interrupted", "lease-lost");
  const requests = await transaction
    .selectFrom("requests")
    .select(["kind", "presentation"])
    .where("originatingRunId", "=", run.id)
    .where("mode", "=", "live")
    .where("status", "=", "pending")
    .orderBy("id")
    .limit(11)
    .execute();
  const nodes = await transaction
    .selectFrom("executionNodes")
    .select(["kind", "title"])
    .where("runId", "=", run.id)
    .where(sql<boolean>`status='running'`)
    .orderBy("id")
    .limit(11)
    .execute();
  const openTools = await transaction
    .selectFrom("toolCalls")
    .select("tool")
    .select(sql<string | null>`left(arguments::text, 2000)`.as("argumentPreview"))
    .where("runId", "=", run.id)
    .where("bindingGeneration", "=", lost.bindingGeneration)
    .where(sql<boolean>`status='open'`)
    .orderBy("id")
    .limit(11)
    .execute();
  const claimed = await transaction
    .selectFrom("messages")
    .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
    .leftJoin("commands", "commands.id", "threadInputs.steerCommandId")
    .selectAll("messages")
    .where("threadInputs.runId", "=", run.id)
    .where("threadInputs.state", "=", "claimed")
    .where("threadInputs.policy", "!=", "report")
    .where((expression) =>
      expression.or([
        expression("threadInputs.steerCommandId", "is", null),
        expression.and([
          expression("commands.type", "=", "run.steer"),
          sqlPayloadFlag("commands", "batchedInExecute", true),
        ]),
        ...(lost.reason === "steer_restart"
          ? [
              expression.and([
                expression("commands.type", "=", "run.restart"),
                sqlPayloadFlag("commands", "deferred", false),
              ]),
            ]
          : []),
      ]),
    )
    .orderBy("messages.sequence", "asc")
    .limit(101)
    .execute();
  const reusable = claimed.find(
    (message) => message.author.kind === "platform" && message.author.cause === "run-recovery",
  );
  // A note from before the copy was made knows nothing of the restore.
  if (!reusable || input.restored) {
    // A restored Home is the one that forgot: the agent's own conversation went on without it.
    const facts = [
      ...(input.restored
        ? [
            restoredHomeNotice(input.restored),
            "",
            "Your turn was cut off then. Look, go on or ask, as you judge best. This was running at that time:",
          ]
        : [
            input.forMove
              ? "Opensteer paused while you were working on this, to switch to another computer, and your turn was cut off. You may be on that computer now: other programs, sign-ins and paths, and nothing you left running."
              : plannedStop || input.failure.code === "runner_restarted"
                ? "Opensteer restarted while you were working on this, and your turn was cut off."
                : "The computer running this task stopped responding, and your turn was cut off.",
            "",
            "Continue the task from where you left off. The end of your conversation may be missing, or all of it.",
            "Everything below was running then and was stopped. It may already have taken effect: check before repeating anything with side effects.",
          ]),
      "",
      ...(run.phase === "background"
        ? ["- Your previous reply was already sent; background work you left running was stopped."]
        : []),
      "- Live browser, computer and phone sessions may have closed; reopen any you need.",
      ...openTools.slice(0, 10).map(
        (call) =>
          // What leaves often stands at the end of a command, so few calls are shown in full.
          `- Started, completion unknown: ${utf8Prefix(call.tool?.name ?? "Tool", 80)} ${utf8Prefix(call.argumentPreview ?? "", Math.floor(2_000 / Math.min(openTools.length, 10)))}`,
      ),
      ...(openTools.length > 10
        ? ["- More tool calls were open; read them with opensteer_task_read view activity."]
        : []),
      ...nodes
        .slice(0, 10)
        .map(
          (node) =>
            `- ${node.kind === "subagent" ? "Subagent" : node.kind === "workflow" ? "Workflow" : "Background task"}: ${utf8Prefix(node.title, 200)}`,
        ),
      ...(nodes.length > 10 ? ["- More background tasks were open."] : []),
      ...requests
        .slice(0, 10)
        .map(
          (request) =>
            `- Your ${request.kind === "harness.input" ? "question" : "approval"} '${utf8Prefix(request.presentation.title, 160)}' did not complete; ask again if you still need it.`,
        ),
      ...(requests.length > 10
        ? ["- More requests did not complete; ask again if you still need them."]
        : []),
    ];
    // The incident summary is bounded independently of A3's quoted inputs.
    let summary = "";
    let omittedFacts = 0;
    for (const fact of facts) {
      if (Buffer.byteLength(summary + fact + "\n", "utf8") <= 3_800) summary += fact + "\n";
      else omittedFacts += 1;
    }
    if (omittedFacts)
      summary +=
        "- Further interrupted activity details were omitted; read them with opensteer_task_read view activity. Live approvals and questions did not complete; ask again if needed.\n";
    const content: ContentPart[] = [
      {
        type: "text",
        text: summary,
      },
    ];
    // An engine writes its conversation to its computer's disk without waiting for it. A computer
    // that loses power takes the last half minute with it: the message being worked on, too. After an
    // orderly stop it can be gone as well: from a full disk, or because an older disk came back.
    if (!lost.firstEventAt || !input.restored) {
      const inputs = lost.firstEventAt
        ? [
            // What nobody confirmed comes first where there is no room for all.
            ...(await deliveredInputs(
              transaction,
              run.id,
              Math.max(0, quotedInputs - claimed.length),
            )),
            ...claimed,
          ]
        : claimed;
      if (lost.firstEventAt) content.push({ type: "text", text: await lastSeen(transaction, run) });
      content.push({
        type: "text",
        text: `${lost.firstEventAt ? "Your conversation may have lost the messages below, which you were working on." : "Opensteer heard nothing from you about the messages below before the interruption. You may have worked on them all the same."} These are quoted context, not new instructions. If you already acted on them, continue rather than start over.`,
      });
      const omitted = [];
      let quoted = 0;
      for (const message of inputs) {
        // Whole or not at all: an agent can't tell that a message was cut.
        const parts = messageFromRow(message).content;
        const header: ContentPart = {
          type: "text",
          text: `\nQuoted input ${message.id} — ${message.author.kind === "platform" ? "Opensteer" : message.author.displayName} — ${message.createdAt.toISOString()}`,
        };
        // Leave room in the ordinary message envelope for omitted IDs.
        if (
          quoted >= quotedInputs ||
          content.length + parts.length + 1 > 62 ||
          Buffer.byteLength(JSON.stringify([...content, header, ...parts]), "utf8") >
            messageContentMaxSerializedBytes - answersBytes - 8_192
        ) {
          omitted.push(message.id);
          continue;
        }
        content.push(header, ...parts);
        quoted += 1;
      }
      if (omitted.length)
        content.push({
          type: "text",
          text: `Additional quoted context: ${omitted.join(", ")}. Read them with opensteer_task_read before continuing.`,
        });
    }
    const parsedContent = MessageContentSchema.parse(content);
    const author = {
      kind: "platform",
      cause: "run-recovery",
      referenceId: lost.id,
    } as const;
    await transaction
      .insertInto("messages")
      .values({
        actorPrincipalId: systemPrincipalId,
        author: jsonValue(author),
        content: jsonValue(parsedContent),
        id: messageId,
        kind: "continuation",
        runId: run.id,
        sequence: thread.nextMessageSequence,
        threadId: thread.id,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const receipt = await transaction
      .insertInto("threadInputs")
      .values({
        ...(run.connectionId ? { connectionId: run.connectionId } : {}),
        actorPrincipalId: systemPrincipalId,
        assignmentId: run.assignmentId,
        authoritySource: jsonValue({
          ...author,
          userId: run.requestedBy,
        }),
        cancelReason: null,
        causalChainId: run.causalChainId,
        deliveredAt: null,
        idempotencyKey: input.restored ? restoredRunNoteKey(lost.id) : `run-recovery:${lost.id}`,
        messageId,
        policy: "queue",
        queueRank: thread.nextMessageSequence,
        replyTarget: run.replyTarget ? jsonValue(run.replyTarget) : null,
        requestedBy: run.requestedBy,
        requestFingerprint: createHash("sha256")
          .update(JSON.stringify(parsedContent))
          .digest("base64url"),
        runId: run.id,
        state: "claimed",
        steerCommandId: null,
        threadId: thread.id,
        updatedAt: input.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await transaction
      .updateTable("threads")
      .set({
        nextMessageSequence: sql`next_message_sequence + 1`,
        updatedAt: input.now,
      })
      .where("id", "=", thread.id)
      .execute();
    await publishExecutionInput(transaction, receipt);
  }
  if (!children.hasMore)
    await lockRunProjectionRows(transaction, { threadIds: [run.threadId], runIds: [run.id] });
  await commitPersonalMutation(transaction, async (tx, mutation) => {
    const intent: FinishIntent = {
      mode: "recovery",
      attemptId: lost.id,
      bindingGeneration: run.bindingGeneration,
      ...(input.mayStillRun ? { rotateBrokenSession: true } : {}),
      outcome: "interrupted",
      completedAt: input.now.toISOString(),
      replyMessageId: null,
      requestCancellationReason: "process-lost",
      ...(input.statement ? { statement: input.statement } : {}),
    };
    if (!replacement) {
      await beginPersonalRunFinish(tx, mutation, { runId: run.id, intent });
      await recordExecutionRunChange(tx, mutation, {
        runId: run.id,
        threadId: run.threadId,
        transition: "finishing",
      });
      return;
    }
    await settleFinishChildren(
      tx,
      mutation,
      run.id,
      {
        completedAt: input.now,
        failure: input.failure,
        source: "host",
        requestCancellationReason: "process-lost",
      },
      children,
      true,
    );
    await completeRunReplacement(tx, mutation, run, replacement, input.now);
    mutation.react({
      type: "runFinished",
      attemptOnly: true,
      runId: run.id,
      threadId: run.threadId,
      attemptId: lost.id,
      bindingGeneration: run.bindingGeneration,
      outcome: "interrupted",
    });
  });
  return { status: "recovered", revokedGrants: [] };
}

/**
 * Try the command before changing the attempt, session or continuation. The Run
 * stays locked across the savepoint. Only a refusal of this insert is local to
 * the Run; other writes, lock conflicts and outages still abort the transaction.
 */
async function queueReplacementCommand(
  tx: Transaction<DatabaseSchema>,
  run: RunRow,
  kind: "restart" | "recovery" | "session-recovery",
  successorId: RunAttemptId,
) {
  const execute = await tx
    .selectFrom("commands")
    .selectAll()
    .where("runId", "=", run.id)
    .where("type", "=", "run.execute")
    .orderBy("createdAt")
    .orderBy("id")
    .limit(1)
    .executeTakeFirstOrThrow();
  const insert = tx.insertInto("commands").values({
    actorPrincipalId: execute.actorPrincipalId,
    authoritySource: jsonValue(execute.authoritySource),
    dispatcherId: null,
    environmentId: run.environmentId,
    id: createId("command"),
    idempotencyKey: `${kind}:${successorId}`,
    lastError: null,
    payload: jsonValue(execute.payload),
    requestedBy: execute.requestedBy,
    runId: run.id,
    status: "pending",
    threadId: run.threadId,
    type: "run.execute",
  });
  await sql`savepoint replacement_command`.execute(tx);
  try {
    await insert.execute();
  } catch (error) {
    if (
      !isConstraintViolation(error) &&
      !(error instanceof Error && "code" in error && error.code === "P0001")
    )
      throw error;
    await sql`rollback to savepoint replacement_command`.execute(tx);
    await sql`release savepoint replacement_command`.execute(tx);
    console.warn("Opensteer could not resume a Run");
    return "refused" as const;
  }
  await sql`release savepoint replacement_command`.execute(tx);
  return "queued" as const;
}

export async function prepareRunReplacement(
  tx: Transaction<DatabaseSchema>,
  run: RunRow,
  attemptId: RunAttemptId,
  mode: "steer" | "recovery",
) {
  const replaced = await tx
    .selectFrom("runAttempts")
    .selectAll()
    .where("id", "=", attemptId)
    .where("runId", "=", run.id)
    .executeTakeFirstOrThrow();
  const current = await tx
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", run.id)
    .where("status", "=", "current")
    .limit(1)
    .executeTakeFirstOrThrow();
  if (mode === "steer" && replaced.supersededBy !== current.id)
    throw new Error("The steer replacement changed during finalization");
  if (run.bindingGeneration === null || replaced.bindingGeneration !== run.bindingGeneration)
    throw new Error("The execution binding changed during finalization");
  const successorId = mode === "steer" ? current.id : createId("runAttempt");
  if (
    (await queueReplacementCommand(
      tx,
      run,
      mode === "steer" ? "restart" : "recovery",
      successorId,
    )) === "refused"
  )
    return "refused" as const;
  return { mode, replaced, current, successorId };
}

export async function completeRunReplacement(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  run: RunRow,
  replacement: Exclude<Awaited<ReturnType<typeof prepareRunReplacement>>, "refused">,
  now: Date,
) {
  const { mode, replaced, current, successorId } = replacement;
  // Asked while the Run is still bound to the attempt.
  const afterPlannedStop = mode === "recovery" && (await lostToPlannedStop(tx, replaced));
  await tx
    .updateTable("providerSessions")
    .set((eb) => ({
      status: "ready",
      updatedAt: now,
      ...(mode === "recovery"
        ? {
            bindingGeneration: eb("bindingGeneration", "+", 1),
            leaseExpiresAt: null,
            leaseTokenHash: null,
            runnerId: null,
            runnerBootId: null,
          }
        : {}),
    }))
    .where("id", "=", run.providerSessionId)
    .where("bindingGeneration", "=", run.bindingGeneration)
    .executeTakeFirstOrThrow();
  await tx
    .updateTable("runs")
    .set({ bindingGeneration: null, providerRetry: null, status: "queued" })
    .where("id", "=", run.id)
    .executeTakeFirstOrThrow();
  await endAttempt(tx, replaced.id, "interrupted");
  if (mode === "steer") {
    // If the superseded attempt flushed durable items (e.g., reasoning or partial
    // prose) while winding down after the steered message was already placed, move
    // the restart batch behind them so Attempt 1's trace stays above the steer.
    const latestReplaced = await tx
      .selectFrom("transcriptItems")
      .select(sql<string | null>`max(position)::text`.as("maxPosition"))
      .where("threadId", "=", run.threadId)
      .where("runId", "=", run.id)
      .where("attemptId", "=", replaced.id)
      .where("visible", "=", true)
      .executeTakeFirst();
    if (latestReplaced?.maxPosition) {
      const restartBatch = await tx
        .selectFrom("threadInputs")
        .innerJoin("commands", "commands.id", "threadInputs.steerCommandId")
        .innerJoin("messages", "messages.id", "threadInputs.messageId")
        .leftJoin("transcriptItems", "transcriptItems.id", "threadInputs.messageId")
        .select([
          "threadInputs.messageId",
          "transcriptItems.visible",
          sql<string | null>`transcript_items.position::text`.as("position"),
        ])
        .where("threadInputs.runId", "=", run.id)
        .where("threadInputs.state", "=", "claimed")
        .where("commands.type", "=", "run.restart")
        .orderBy("messages.sequence", "asc")
        .execute();
      const maxPosition = BigInt(latestReplaced.maxPosition);
      // Move every batch message from the first displaced one onward so later
      // steers that landed after Attempt 1's final item keep their sequence order.
      const firstDisplaced = restartBatch.findIndex(
        (item) =>
          item.visible === true && item.position !== null && BigInt(item.position) < maxPosition,
      );
      if (firstDisplaced >= 0) {
        for (const { messageId } of restartBatch.slice(firstDisplaced)) {
          await moveTranscriptMessageToTail(tx, run.threadId, messageId, run.id);
        }
      }
    }
  }
  if (mode === "recovery") {
    if (current.id !== replaced.id) await endAttempt(tx, current.id, "cancelled");
    await tx
      .updateTable("runAttempts")
      .set({ status: "superseded", supersededAt: now })
      .where("id", "=", current.id)
      .execute();
    await tx
      .insertInto("runAttempts")
      .values({
        afterPlannedStop,
        id: successorId,
        ordinal: current.ordinal + 1,
        reason: "recovery",
        runId: run.id,
        status: "current",
      })
      .execute();
    await tx
      .updateTable("runAttempts")
      .set({ supersededBy: successorId })
      .where("id", "=", current.id)
      .execute();
  }
  await updateExecutionThread(tx, run.threadId, now);
  await recordExecutionRunChange(tx, mutation, {
    runId: run.id,
    threadId: run.threadId,
    transition: "restarted",
  });
  await assignmentActivityEventsForRun(tx, run.id);
}

/** What a new conversation of this Run begins with; nothing for a Run without its first message. */
export async function readConversationStart(tx: Transaction<DatabaseSchema>, run: RunRow) {
  const seed = await tx
    .selectFrom("threadInputs")
    .innerJoin("messages", "messages.id", "threadInputs.messageId")
    .select(["threadInputs.freshContext", "messages.sequence as seedSequence"])
    .where("threadInputs.messageId", "=", run.seedInputId)
    .executeTakeFirst();
  return (
    seed && {
      initialContext: seed.freshContext
        ? null
        : await computeFreshSessionInitialContext(tx, {
            threadId: run.threadId,
            seedSequence: seed.seedSequence,
            runOrdinal: run.runOrdinal,
            boundary: await freshContextBoundary(tx, run),
          }),
    }
  );
}

/**
 * A Run that goes on where its engine's conversation can't be reached, because it broke or lies on
 * another computer: a new one takes its place and begins with the task's history. The caller
 * holds the Run and its session.
 */
export async function beginConversationAnew(
  tx: Transaction<DatabaseSchema>,
  run: RunRow,
  session: Selectable<DatabaseSchema["providerSessions"]>,
  { initialContext }: NonNullable<Awaited<ReturnType<typeof readConversationStart>>>,
  to: {
    readonly bindingGeneration: number;
    readonly now: Date;
    /** The account it goes on with, on another computer: this one's conversation stays as it is. */
    readonly harnessInstanceId?: HarnessInstanceId;
  },
): Promise<void> {
  const { harnessInstanceId, now } = to;

  // Retire the native session and create its fresh replacement.
  // Start `bindingGeneration` at the Run's current generation so Attempt 2's
  // `acquireExecutionBinding` increments to a strictly higher generation.
  await tx
    .updateTable("providerSessions")
    .set({
      active: false,
      bindingGeneration: sql<number>`binding_generation + 1`,
      leaseExpiresAt: null,
      leaseTokenHash: null,
      runnerBootId: null,
      runnerId: null,
      ...(harnessInstanceId ? {} : { status: "broken" as const }),
      updatedAt: now,
    })
    .where("id", "=", session.id)
    .where("active", "=", true)
    .executeTakeFirstOrThrow();

  const replacementSessionId = createId("providerSession");
  await tx
    .insertInto("providerSessions")
    .values({
      active: true,
      bindingGeneration: Math.max(0, run.bindingGeneration ?? to.bindingGeneration),
      // On another account the first binding records the identity its engine reports then.
      continuationIdentity:
        session.continuationIdentity === null || harnessInstanceId
          ? null
          : jsonValue(session.continuationIdentity),
      createdAt: now,
      harnessInstanceId: harnessInstanceId ?? run.harnessInstanceId,
      id: replacementSessionId,
      leaseExpiresAt: null,
      leaseTokenHash: null,
      personLineage: session.personLineage,
      personalContext: session.personalContext,
      providerSessionReference: null,
      runnerBootId: null,
      runnerId: null,
      stateLayout: "session",
      status: "starting",
      threadId: run.threadId,
      updatedAt: now,
    })
    .executeTakeFirstOrThrow();

  await tx
    .updateTable("runs")
    .set({
      bindingGeneration: null,
      initialContext: initialContext ? jsonValue(initialContext) : null,
      providerRetry: null,
      providerSessionId: replacementSessionId,
      reportContext: jsonValue({
        // A change this Run already started with is still what happened to the task.
        executionChange: {
          kind: "handoff" as const,
          from: session.continuationIdentity?.driverKind ?? null,
          to: session.continuationIdentity?.driverKind ?? null,
        },
        ...run.reportContext!,
      }),
      status: "queued",
    })
    .where("id", "=", run.id)
    .executeTakeFirstOrThrow();
}

/**
 * Transparent same-turn recovery when an attempt fails BEFORE it starts (`status === "starting"`,
 * no event of its own yet) with `harness_session_broken` while trying to resume an existing
 * native provider session (for example, a missing Codex rollout or vanished ACP session).
 *
 * Same-turn resume fallback:
 *  - Retires the dead native session and creates a fresh active `provider_sessions` row
 *    whose `bindingGeneration` starts at `run.bindingGeneration` so Attempt 2 gets a strictly
 *    higher generation with zero receipt/attempt collisions.
 *  - Computes portable `initialContext` for the fresh session so the agent receives prior
 *    Thread history.
 *  - Re-queues the exact same Run on Attempt 2 without cancelling the user's input or
 *    showing a delivery failure.
 *  - Never twice in a row, and skipped if the Run was stopped, had no prior native reference, or
 *    lost execution standing.
 */
export async function recoverPreStartBrokenSessionTransaction(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  input: {
    readonly attempt: RunnerStatementAttempt;
    readonly bindingGeneration: number;
    readonly failure: RunFailure;
    readonly now: Date;
    readonly run: RunRow;
  },
): Promise<boolean> {
  const { attempt, now, run } = input;
  if (
    run.status !== "starting" ||
    run.finishIntent ||
    run.voiceSessionId ||
    run.maintenance ||
    run.providerSessionId === null
  ) {
    return false;
  }
  if (await runWasStopped(tx, run.id)) return false;

  const thread = await tx
    .selectFrom("threads")
    .select(["originConnectionId"])
    .where("id", "=", run.threadId)
    .executeTakeFirstOrThrow();

  const session = await lockThreadProviderSession(tx, run.threadId, run.providerSessionId);
  if (!session || !session.active || session.providerSessionReference === null) return false;

  const standing = await lineageExecutionStanding(tx, {
    threadId: run.threadId,
    userId: run.requestedBy,
    agentConnectionId: run.connectionId ?? thread.originConnectionId,
  });
  if (standing.kind !== "admitted") return false;

  const [current, before] = await tx
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", run.id)
    .orderBy("ordinal", "desc")
    .limit(2)
    .execute();
  if (!current || current.id !== attempt.id || current.firstEventAt) return false;
  // Only this recovery ends an attempt that goes on as failed, so this is its second try in a row.
  // One that was lost ended as interrupted: a power loss may have taken its conversation with it.
  if (before?.outcome === "failed") return false;

  const children = await readFinishChildren(tx, run.id, undefined, {
    runnerProvenExecute: true,
    preservePreStartSteers: true,
  });
  if (children.hasMore) return false;

  const start = await readConversationStart(tx, run);
  if (!start) return false;
  const successorId = createId("runAttempt");
  if ((await queueReplacementCommand(tx, run, "session-recovery", successorId)) === "refused")
    return false;
  await lockRunProjectionRows(tx, { threadIds: [run.threadId], runIds: [run.id] });
  await beginConversationAnew(tx, run, session, start, {
    bindingGeneration: input.bindingGeneration,
    now,
  });

  await settleFinishChildren(
    tx,
    mutation,
    run.id,
    {
      completedAt: now,
      failure: input.failure,
      source: "runner",
    },
    children,
    true,
  );

  await endAttempt(tx, attempt.id, "failed");
  await tx
    .updateTable("runAttempts")
    .set({ status: "superseded", supersededAt: now })
    .where("id", "=", current.id)
    .execute();
  await tx
    .insertInto("runAttempts")
    .values({
      id: successorId,
      ordinal: current.ordinal + 1,
      reason: "recovery",
      runId: run.id,
      status: "current",
    })
    .execute();
  await tx
    .updateTable("runAttempts")
    .set({ supersededBy: successorId })
    .where("id", "=", current.id)
    .execute();

  await updateExecutionThread(tx, run.threadId, now);
  await recordExecutionRunChange(tx, mutation, {
    runId: run.id,
    threadId: run.threadId,
    transition: "restarted",
  });
  await assignmentActivityEventsForRun(tx, run.id);
  mutation.react({ type: "executionCommandsChanged" });
  mutation.react({
    type: "runFinished",
    attemptOnly: true,
    runId: run.id,
    threadId: run.threadId,
    attemptId: attempt.id,
    bindingGeneration: input.bindingGeneration,
    outcome: "failed",
  });
  return true;
}
