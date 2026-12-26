import { redactToolArgumentsForStorage } from "@opensteer/protocol/command-table";
import { classifyToolCall, settleToolStep } from "@opensteer/protocol";
import { outsideName } from "@opensteer/shared/outsideName";
import { assignmentWasCancelled } from "./execution-authority.js";
import {
  OpensteerError,
  IntegrationCallSubjectSchema,
  isIntegrationGatewayTool,
  ToolIdentitySchema,
  ToolOutputSchema,
  type ToolIdentity,
  type ToolOutput,
  type IntegrationCallSubject,
} from "@opensteer/core";
import { sql, type Selectable } from "kysely";
import type { PersonalMutation, PersonalMutationTransaction } from "./personal-mutation.js";
import { personalArgumentDigest } from "./personal-runner-receipts.js";
import type { ToolCallTable } from "./personal-state-schema.js";
import type { RunRow } from "./schema.js";
import { retainedToolImages, toolCallId, toolCardView } from "./transcript-store.js";
import { itemColumns, itemView } from "./personal-sync-store.js";
import { storableJson } from "./storable-json.js";

type ToolKey = Pick<
  ToolCallTable,
  "threadId" | "runId" | "attemptId" | "bindingGeneration" | "nodeId" | "callId" | "origin"
>;
type Transaction = PersonalMutationTransaction;
type ToolResult = {
  readonly output: ToolOutput;
  readonly isError: boolean;
  /** What the engine said beyond `isError` (`tool.completed`'s `outcome`). */
  readonly outcome?: "declined" | "cancelled" | undefined;
  /** When it finished by this Host's clock; now, unless the report waited. */
  readonly at?: Date;
};
// Everything but arguments: a card and its callers never read them back.
const callColumns = [
  "id",
  "threadId",
  "runId",
  "attemptId",
  "bindingGeneration",
  "nodeId",
  "callId",
  "origin",
  "tool",
  "integration",
  "step",
  "status",
  "isError",
  "startedAt",
  "completedAt",
  "completionOrder",
] as const;
type CallCard = Pick<Selectable<ToolCallTable>, (typeof callColumns)[number]>;
export interface HostToolEffectHandle {
  readonly toolCallId: string;
  readonly origin: Exclude<ToolKey["origin"], "runner">;
}

/**
 * What the caller already locked: a Run, with its task locked after it and known to be present (the
 * Runner statement path passes the rows it admitted the statement against), and perhaps the
 * attempt, found current and not ended.
 */
interface HeldToolScope {
  readonly run: RunRow;
  readonly currentAttemptId?: ToolKey["attemptId"] | undefined;
}

async function lockToolScope(tx: Transaction, key: ToolKey, held?: HeldToolScope) {
  const locked = held?.run;
  const run =
    locked?.id === key.runId
      ? locked
      : await tx
          .selectFrom("runs")
          .select(["threadId", "finishIntent", "status", "bindingGeneration", "assignmentId"])
          .where("id", "=", key.runId)
          .forNoKeyUpdate()
          .executeTakeFirst();
  if (!run || run.threadId !== key.threadId)
    throw new OpensteerError({ code: "forbidden", message: "Tool call is outside its Run" });
  if (await assignmentWasCancelled(tx, run.assignmentId))
    throw new OpensteerError({ code: "forbidden", message: "Tool call assignment was cancelled" });
  const thread =
    run === locked
      ? { removedAt: null }
      : await tx
          .selectFrom("threads")
          .select(["id", "removedAt"])
          .where("id", "=", key.threadId)
          .forNoKeyUpdate()
          .executeTakeFirst();
  if (!thread || thread.removedAt)
    throw new OpensteerError({ code: "forbidden", message: "Tool call task is unavailable" });
  if (key.nodeId) {
    const node = await tx
      .selectFrom("executionNodes")
      .select("id")
      .where("id", "=", key.nodeId)
      .where("runId", "=", key.runId)
      .where("attemptId", "=", key.attemptId)
      .where("status", "=", "running")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!node)
      throw new OpensteerError({ code: "forbidden", message: "Tool call is outside its node" });
  }
  if (key.origin === "runner") {
    if (
      key.bindingGeneration === null ||
      key.callId.startsWith("harness:") ||
      key.callId.startsWith("computer:")
    )
      throw new OpensteerError({ code: "conflict", message: "Invalid Runner tool call identity" });
  } else {
    const namespace = key.origin === "host-harness" ? "harness:" : "computer:";
    if (!key.callId.startsWith(namespace))
      throw new OpensteerError({ code: "conflict", message: "Invalid Host tool call identity" });
  }
  if (
    key.bindingGeneration !== run.bindingGeneration ||
    (key.bindingGeneration === null && key.attemptId !== null)
  )
    throw new OpensteerError({ code: "conflict", message: "Tool call binding has ended" });
  if (key.bindingGeneration !== null) {
    const attempt =
      key.attemptId &&
      (run === locked && held?.currentAttemptId === key.attemptId
        ? { id: key.attemptId }
        : await tx
            .selectFrom("runAttempts")
            .select("id")
            .where("id", "=", key.attemptId)
            .where("runId", "=", key.runId)
            .where("bindingGeneration", "=", key.bindingGeneration)
            .where("status", "=", "current")
            .where("endedAt", "is", null)
            .forNoKeyUpdate()
            .executeTakeFirst());
    if (!attempt)
      throw new OpensteerError({ code: "conflict", message: "Tool call binding has ended" });
    if (key.origin !== "runner") {
      const grant = await tx
        .selectFrom("grants")
        .select("id")
        .where("runId", "=", key.runId)
        .where("attemptId", "=", attempt.id)
        .where("bindingGeneration", "=", key.bindingGeneration)
        .where(sql<boolean>`status='active'`)
        .limit(1)
        .executeTakeFirst();
      if (!grant)
        throw new OpensteerError({ code: "forbidden", message: "Tool call grant has ended" });
    }
  }
  return run;
}

function acceptsTools(run: Awaited<ReturnType<typeof lockToolScope>>) {
  return (
    !run.finishIntent &&
    run.status !== "completed" &&
    run.status !== "failed" &&
    run.status !== "interrupted"
  );
}

function requireToolAdmission(run: Awaited<ReturnType<typeof lockToolScope>>) {
  if (!acceptsTools(run))
    throw new OpensteerError({
      code: "conflict",
      message: "The Run no longer accepts tool activity",
    });
}

/** `position` is a new card's place; null for a card that has one. */
async function storeToolCard(
  tx: Transaction,
  mutation: PersonalMutation,
  call: CallCard,
  newPosition: string | null,
) {
  const id = `tool:${call.id}`;
  const view = toolCardView(call);
  const held = mutation.transcriptPlacement(id);
  const publish = (row: Parameters<typeof itemView>[0]) =>
    mutation.change(
      {
        scopeKey: call.nodeId ? `node:${call.nodeId}` : `thread:${call.threadId}`,
        entityKind: "item",
        entityId: id,
        operation: "upsert",
      },
      () => itemView(row),
    );
  // A card this same commit has yet to write is written once, as it stands last.
  const position = held?.position ?? newPosition;
  if (position === null) {
    mutation.stageTranscript(
      id,
      undefined,
      async () =>
        publish(
          await tx
            .updateTable("transcriptItems")
            .set({ revision: mutation.sequence, view })
            .where("id", "=", id)
            .returning(itemColumns)
            .executeTakeFirstOrThrow(),
        ),
      true,
    );
    return;
  }
  mutation.stageTranscript(
    id,
    held ?? {
      position,
      nodeId: call.nodeId,
      visible: true,
      isTurnStart: false,
    },
    async () => {
      const row = await tx
        .insertInto("transcriptItems")
        .values({
          id,
          threadId: call.threadId,
          runId: call.runId,
          attemptId: call.attemptId,
          nodeId: call.nodeId,
          kind: "tool",
          position,
          revision: mutation.sequence,
          visible: true,
          isTurnStart: false,
          createdAt: call.startedAt ?? call.completedAt!,
          toolCallId: call.id,
          view,
        })
        .onConflict((conflict) =>
          conflict.column("id").doUpdateSet((eb) => ({
            revision: eb.ref("excluded.revision"),
            view: eb.ref("excluded.view"),
          })),
        )
        .returning(itemColumns)
        .executeTakeFirstOrThrow();
      publish(row);
    },
    true,
  );
}

async function currentCall(tx: Transaction, id: string) {
  return tx
    .selectFrom("toolCalls")
    .select([...callColumns, "output", "argumentDigest", "provisional"])
    .where("id", "=", id)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

export async function startPersonalToolCall(
  tx: Transaction,
  mutation: PersonalMutation,
  input: ToolKey & {
    readonly tool: ToolIdentity;
    readonly arguments: unknown;
    /** Optional precomputed private Host-keyed digest when `arguments` was redacted before storage. */
    readonly argumentDigest?: Buffer;
    readonly integration?: IntegrationCallSubject;
    readonly provisional?: true;
    /** When it started by this Host's clock; now, unless the report waited. */
    readonly at?: Date;
  },
  locked?: HeldToolScope,
) {
  const run = await lockToolScope(tx, input, locked);
  const tool = ToolIdentitySchema.parse(input.tool);
  const subject = input.integration;
  const app = subject?.computerApp;
  const integration = subject
    ? IntegrationCallSubjectSchema.parse(
        app
          ? { ...subject, computerApp: { ...app, app: outsideName(app.app, 240) || "App" } }
          : subject,
      )
    : null;
  const id = toolCallId(input);
  const existing = await currentCall(tx, id);
  const normalized = storableJson(redactToolArgumentsForStorage(input.arguments ?? null, tool));
  const args = JSON.stringify(normalized);
  if (Buffer.byteLength(args) > 480 * 1024)
    throw new OpensteerError({
      code: "resource_exhausted",
      message: "Tool arguments exceed their retained limit",
    });
  const digest = input.argumentDigest ?? personalArgumentDigest(normalized);
  // Read from what storage keeps, so a step never holds what redaction drops.
  const step = classifyToolCall({ tool, arguments: normalized, integration });
  if (existing) {
    if (
      existing.origin !== input.origin ||
      existing.tool?.name !== tool.name ||
      existing.tool.namespace !== tool.namespace
    )
      throw new OpensteerError({
        code: "conflict",
        message: "Tool call identity was already used",
      });
    requireToolAdmission(run);
    if (existing.status === "open" && existing.provisional && !input.provisional) {
      const updated = await tx
        .updateTable("toolCalls")
        .set({
          arguments: sql`${args}::jsonb`,
          provisional: false,
          integration: existing.integration ?? integration,
          step: classifyToolCall({
            tool,
            arguments: normalized,
            integration: existing.integration ?? integration,
          }),
        })
        .where("id", "=", id)
        .returning([...callColumns, "output"])
        .executeTakeFirstOrThrow();
      await storeToolCard(tx, mutation, updated, null);
      return { call: updated, started: false };
    }
    const matches = (
      existing.argumentDigest ??
      personalArgumentDigest(
        (
          await tx
            .selectFrom("toolCalls")
            .select("arguments")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).arguments,
      )
    ).equals(digest);
    if (input.origin !== "runner" && matches)
      return {
        call: existing,
        started: false,
        outcome:
          existing.status === "completed" ? ("result" as const) : ("outcome-unknown" as const),
      };
    if (existing.status !== "open")
      throw new OpensteerError({ code: "conflict", message: "Tool call has already finished" });
    if (matches && (existing.provisional || !input.provisional))
      return { call: existing, started: false };
    throw new OpensteerError({
      code: "conflict",
      message: "Tool call arguments have already been recorded",
    });
  }
  if (input.provisional && input.origin !== "runner")
    throw new OpensteerError({
      code: "bad_request",
      message: "Only a Runner can report a provisional tool call",
    });
  requireToolAdmission(run);
  const position = await mutation.allocateTranscriptPosition(tx, input.threadId);
  const call = await tx
    .insertInto("toolCalls")
    .values({
      id,
      threadId: input.threadId,
      runId: input.runId,
      attemptId: input.attemptId,
      bindingGeneration: input.bindingGeneration,
      nodeId: input.nodeId,
      callId: input.callId,
      origin: input.origin,
      tool,
      integration,
      step,
      arguments: sql`${args}::jsonb`,
      argumentDigest: input.origin === "runner" ? null : digest,
      provisional: input.provisional ?? false,
      status: "open",
      startedAt: input.at ?? mutation.state.now,
      output: null,
      isError: null,
      completedAt: null,
      completionOrder: null,
    })
    .returning([...callColumns, "output"])
    .executeTakeFirstOrThrow();
  await storeToolCard(tx, mutation, call, position);
  mutation.react({
    type: "teamStep",
    runId: call.runId,
    toolName: tool.name,
    isIntegration: integration !== null || isIntegrationGatewayTool(tool),
  });
  const handle: HostToolEffectHandle | undefined =
    input.origin === "runner" ? undefined : { toolCallId: call.id, origin: input.origin };
  return { call, started: true, handle };
}

export async function completePersonalToolCall(
  tx: Transaction,
  mutation: PersonalMutation,
  input: ToolKey & ToolResult & { readonly origin: "runner" },
  locked?: HeldToolScope,
) {
  return completeToolCall(tx, mutation, toolCallId(input), input, locked);
}

export async function completePersonalHostToolCall(
  tx: Transaction,
  mutation: PersonalMutation,
  handle: HostToolEffectHandle,
  result: ToolResult,
) {
  const call = await tx
    .selectFrom("toolCalls")
    .select([
      "id",
      "threadId",
      "runId",
      "attemptId",
      "bindingGeneration",
      "nodeId",
      "callId",
      "origin",
      "status",
    ])
    .where("id", "=", handle.toolCallId)
    .where("origin", "=", handle.origin)
    .executeTakeFirst();
  if (!call)
    throw new OpensteerError({
      code: "not_found",
      message: "The admitted tool effect is unavailable",
    });
  if (call.status !== "open") {
    const settled = await currentCall(tx, call.id);
    if (!settled) throw new Error("Settled tool effect disappeared");
    return { call: settled, completed: false };
  }
  return completeToolCall(tx, mutation, call.id, { ...call, ...result });
}

async function completeToolCall(
  tx: Transaction,
  mutation: PersonalMutation,
  id: string,
  input: ToolKey & ToolResult,
  locked?: HeldToolScope,
) {
  const run = await lockToolScope(tx, input, locked);
  const call = await currentCall(tx, id);
  if (call?.origin && call.origin !== input.origin)
    throw new OpensteerError({
      code: "conflict",
      message: "Tool call belongs to another namespace",
    });
  if (call?.status === "completed") return { call, completed: false };
  // The engine can report a result after cancelling its MCP wait. Only a cancelled
  // wait has output. An interruption by Run cleanup must stay final.
  if (
    call?.status === "interrupted" &&
    (input.origin !== "runner" ||
      call.output === null ||
      input.outcome === "cancelled" ||
      !acceptsTools(run))
  )
    return { call, completed: false };
  if (!call && input.origin !== "runner")
    throw new OpensteerError({
      code: "not_found",
      message: "The admitted tool effect is unavailable",
    });
  requireToolAdmission(run);
  const output = ToolOutputSchema.parse(input.output);
  const order = await mutation.allocateTranscriptPosition(tx, input.threadId);
  // A result whose start never arrived has no identity to read a step from.
  const started = call
    ? call.step
    : classifyToolCall({ tool: null, arguments: null, integration: null });
  const step = settleToolStep(started, {
    tool: call?.tool ?? null,
    output,
    isError: input.isError,
    ...(input.outcome === "declined" ? { declined: true } : {}),
  });
  // A call the engine gave up on never returned: what it did is unknown, so it is interrupted,
  // never completed or failed, and keeps whatever output the engine gave.
  const cut = input.outcome === "cancelled";
  const at = input.at ?? mutation.state.now;
  const final = cut
    ? { status: "interrupted" as const, output, step, completedAt: at }
    : {
        status: "completed" as const,
        output,
        isError: input.isError,
        step,
        completedAt: at,
        completionOrder: order,
      };
  const completed = call
    ? await tx
        .updateTable("toolCalls")
        .set(final)
        .where("id", "=", id)
        .returning(callColumns)
        .executeTakeFirstOrThrow()
    : await tx
        .insertInto("toolCalls")
        .values({
          id,
          threadId: input.threadId,
          runId: input.runId,
          attemptId: input.attemptId,
          bindingGeneration: input.bindingGeneration,
          nodeId: input.nodeId,
          callId: input.callId,
          origin: input.origin,
          tool: null,
          integration: null,
          arguments: null,
          argumentDigest: null,
          startedAt: null,
          ...final,
        })
        .returning(callColumns)
        .executeTakeFirstOrThrow();
  await storeToolCard(tx, mutation, completed, call ? null : order);
  const images = cut ? [] : retainedToolImages(completed, output.images ?? [], order);
  if (images.length) await tx.insertInto("toolOutputImages").values(images).execute();
  mutation.react({
    type: "liveClosed",
    itemId: `tool:${completed.id}`,
    runId: completed.runId,
    attemptId: completed.attemptId,
    bindingGeneration: completed.bindingGeneration,
    threadId: completed.threadId,
    nodeId: completed.nodeId,
    afterSequence: mutation.sequence,
  });
  return { call: completed, completed: true };
}

export async function interruptPersonalToolCalls(
  tx: Transaction,
  mutation: PersonalMutation,
  runId: ToolKey["runId"],
  ids: readonly string[],
  completedAt = mutation.state.now,
) {
  if (!ids.length) return;
  if (ids.length > 128) throw new Error("A tool interruption batch exceeded the Run fence");
  const current = await tx
    .selectFrom("toolCalls")
    .select(["id", "bindingGeneration"])
    .where("id", "in", [...ids])
    .where("runId", "=", runId)
    .where("status", "=", "open")
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (!current.length) return;
  const callIds = current.map(({ id }) => id);
  await tx
    .updateTable("toolCalls")
    .set({ status: "interrupted", completedAt })
    .where("id", "in", callIds)
    .execute();
  for (const call of current) {
    const id = `tool:${call.id}`;
    mutation.stageTranscript(id, undefined, async () => {
      const card = await tx
        .updateTable("transcriptItems")
        .set({
          revision: mutation.sequence,
          view: sql`view || jsonb_build_object('status','stopped','completedAt',${completedAt.toISOString()}::text)`,
        })
        .where("id", "=", id)
        .returning(itemColumns)
        .executeTakeFirst();
      if (!card) return;
      mutation.react({
        type: "liveClosed",
        itemId: id,
        runId,
        attemptId: card.attemptId,
        bindingGeneration: call.bindingGeneration,
        threadId: card.threadId,
        nodeId: card.nodeId,
        afterSequence: mutation.sequence,
      });
      mutation.change(
        {
          scopeKey: card.nodeId ? `node:${card.nodeId}` : `thread:${card.threadId}`,
          entityKind: "item",
          entityId: id,
          operation: "upsert",
        },
        () => itemView(card),
      );
    });
  }
}
