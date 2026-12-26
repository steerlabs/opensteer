import { getHarnessCatalog, getModelAccess, type HarnessInstanceRecord } from "./harness-store.js";
import { companyOf } from "./company.js";
import { personalSettings } from "./personal-settings-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  DEFAULT_THREAD_ACCESS_MODE,
  enforceableAccessMode,
  matchModelSelection,
  nonTerminalRunStatuses,
  OpensteerError,
  voiceCallSeed,
  voiceModelSelection,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunId,
  type SelectionCatalog,
  type ThreadAccessMode,
  type ThreadId,
  type MessageOrigin,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import "./connection.js";
import { createThreadInTransaction } from "./thread-store.js";
import { environmentAgentsOff, agentsOffMessage } from "./device-store.js";
import { enqueueThreadInputInTransaction } from "./thread-inbox.js";
import { enqueueRunnerControlInTransaction } from "./command-store.js";
import { lockCommandIdempotency, type ChannelLinks } from "./store-primitives.js";
import type { RevokedRunGrant } from "./run-grants.js";
const liveRunStatuses: readonly string[] = nonTerminalRunStatuses;

function ownerVoiceThreads(database: Kysely<DatabaseSchema>, ownerId: UserId) {
  return database
    .selectFrom("threads")
    .innerJoin("personalSettings", "personalSettings.ownerId", "threads.createdBy")
    .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
    .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .where("personalSettings.voiceThreadId", "is not", null)
    .where("threads.createdBy", "=", ownerId)
    .where("threads.purpose", "=", "voice")
    .where("threads.removedAt", "is", null);
}

/** A removed computer keeps its conversation. Only the person's current one takes calls. */
export function voiceHistories(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  includeComputer = false,
) {
  return ownerVoiceThreads(database, ownerId)
    .select([
      "threads.id",
      "threads.createdAt",
      sql<boolean>`runners.revoked_at is not null`.as("removed"),
    ])
    .$if(includeComputer, (query) => query.select("threads.environmentId"))
    .orderBy("threads.createdAt", "desc")
    .orderBy("threads.id", "desc")
    .execute();
}

export function resolveVoiceCall(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  sessionId: string,
) {
  return database
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select([
      "threads.id as threadId",
      "threads.environmentId",
      "runs.voiceSessionId as sessionId",
      "runs.id as runId",
      "runs.createdAt as admittedAt",
      "runs.status",
      "threads.status as threadStatus",
    ])
    .where("runs.requestedBy", "=", ownerId)
    .where("runs.voiceSessionId", "=", sessionId)
    .executeTakeFirst();
}

/** Only an explicit open may replace the current conversation. Starting a call never does. */
async function ensureVoiceThread(
  tx: Transaction<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly environmentId: EnvironmentId;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly accessMode?: ThreadAccessMode;
    /** Live driver and account facts from admission. Never supplied by a client. */
    readonly execution?: {
      readonly account: Pick<HarnessInstanceRecord, "providedBy">;
      readonly accessModes: readonly ThreadAccessMode[];
      readonly models: SelectionCatalog["models"];
    };
  },
  replaceThreadId?: ThreadId,
): Promise<{
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly harnessInstanceId: HarnessInstanceId;
}> {
  const settings = await personalSettings(tx);
  if (settings.ownerId !== input.ownerId)
    throw new OpensteerError({
      code: "forbidden",
      message: "Voice belongs to the personal owner.",
    });
  const { execution } = input;
  if (
    execution &&
    (
      await tx
        .selectNoFrom(environmentAgentsOff(input.environmentId).as("off"))
        .executeTakeFirstOrThrow()
    ).off
  )
    throw new OpensteerError({
      code: "forbidden",
      reason: "voice-account-unavailable",
      message: agentsOffMessage,
    });
  const checkMode = (mode: ThreadAccessMode) => {
    const ceiling = companyOf(tx).policy?.access ?? null;
    if (execution && !enforceableAccessMode(execution.accessModes, mode, ceiling))
      throw new OpensteerError({
        code: "conflict",
        reason: "voice-configuration-unavailable",
        message: "The engine cannot enforce the selected access mode.",
      });
  };
  if (replaceThreadId !== undefined) {
    const removed =
      settings.voiceThreadId === replaceThreadId &&
      (await ownerVoiceThreads(tx, input.ownerId)
        .select("threads.id")
        .where("threads.id", "=", replaceThreadId)
        .where("threads.environmentId", "!=", input.environmentId)
        .where("runners.revokedAt", "is not", null)
        .executeTakeFirst());
    if (!removed || !execution || (input.accessMode && input.accessMode !== "approval-required"))
      throw new OpensteerError({
        code: "conflict",
        reason: "voice-configuration-unavailable",
        message: "Open Voice history again to start a new conversation on another computer.",
      });
  } else if (settings.voiceThreadId) {
    const thread = await tx
      .selectFrom("threads")
      .select(["environmentId", "harnessInstanceId", "accessMode", "modelSelection"])
      .where("id", "=", settings.voiceThreadId)
      .executeTakeFirstOrThrow();
    if (execution && thread.harnessInstanceId === input.harnessInstanceId) {
      checkMode(thread.accessMode);
      const access = (await getModelAccess(tx))(execution.account);
      if (
        matchModelSelection(execution.models, thread.modelSelection, "saved", access).kind ===
        "model-unavailable"
      )
        throw new OpensteerError({
          code: "conflict",
          reason: "voice-configuration-unavailable",
          message: "Choose an available model in Voice history.",
        });
    }
    return {
      threadId: settings.voiceThreadId,
      environmentId: thread.environmentId,
      harnessInstanceId: thread.harnessInstanceId,
    };
  }
  const accessMode = replaceThreadId
    ? "approval-required"
    : (input.accessMode ?? DEFAULT_THREAD_ACCESS_MODE);
  checkMode(accessMode);
  const catalog = await getHarnessCatalog(tx, input.environmentId, input.harnessInstanceId);
  const modelSelection = voiceModelSelection(catalog);
  if (!modelSelection)
    throw new OpensteerError({
      code: "conflict",
      reason: "voice-account-unavailable",
      message: "Voice model unavailable.",
    });
  const created = await createThreadInTransaction(
    tx,
    {
      createdBy: input.ownerId,
      environmentId: input.environmentId,
      harnessInstanceId: input.harnessInstanceId,
      accessMode,
      idempotencyKey: `voice-thread:${replaceThreadId ?? input.ownerId}`,
      modelSelection,
      title: "Voice",
      purpose: "voice",
    },
    replaceThreadId,
  );
  return {
    threadId: created.thread.id,
    environmentId: input.environmentId,
    harnessInstanceId: input.harnessInstanceId,
  };
}

/** Opens the person's Voice Thread without starting a call. */
export async function openVoiceThread(
  database: Kysely<DatabaseSchema>,
  input: Parameters<typeof ensureVoiceThread>[1] & { readonly replaceThreadId?: ThreadId },
) {
  return commitPersonalMutation(database, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`voice:${input.ownerId}`}, 0))`.execute(
      tx,
    );
    return ensureVoiceThread(tx, input, input.replaceThreadId);
  });
}

/**
 * Each call owns one Run. It can replace another call, but a result or answer
 * that arrived between calls keeps its turn. Retry after that writer finishes.
 */
export async function startVoiceCall(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: Parameters<typeof ensureVoiceThread>[1] & {
    sessionId: string;
    origin?: MessageOrigin;
  },
) {
  return commitPersonalMutation(database, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`voice:${input.ownerId}`}, 0))`.execute(
      tx,
    );
    const existing = await resolveVoiceCall(tx, input.ownerId, input.sessionId);
    if (existing)
      return {
        busy: false as const,
        ...existing,
        revokedGrants: [],
      };
    await lockCommandIdempotency(tx, input.ownerId, `voice-seed:${input.sessionId}`);
    const opened = await ensureVoiceThread(tx, input);
    const thread = await tx
      .selectFrom("threads")
      .select(["id", "environmentId", "harnessInstanceId"])
      .where("id", "=", opened.threadId)
      .executeTakeFirstOrThrow();
    if (
      thread.environmentId !== input.environmentId ||
      thread.harnessInstanceId !== input.harnessInstanceId
    )
      throw new OpensteerError({
        code: "conflict",
        reason: "voice-account-unavailable",
        message: "This voice account is not the one the Voice Thread uses.",
      });
    const running = await tx
      .selectFrom("runs")
      .select(["id", "voiceSessionId"])
      .where("threadId", "=", thread.id)
      .where("status", "in", nonTerminalRunStatuses)
      .orderBy("id")
      .execute();
    if (running.length) {
      const revokedGrants: RevokedRunGrant[] = [];
      for (const { id, voiceSessionId } of running) {
        if (voiceSessionId === null) continue;
        const stopped = await stopLiveRun(tx, links, input.ownerId, thread.id, id);
        revokedGrants.push(...stopped.revokedGrants);
      }
      return {
        busy: true as const,
        revokedGrants,
      };
    }
    const seed = await enqueueThreadInputInTransaction(tx, {
      threadId: thread.id,
      requestedBy: input.ownerId,
      source: {
        kind: "human",
        ...(input.origin ? { origin: input.origin } : {}),
      },
      content: [
        {
          type: "text",
          text: voiceCallSeed,
        },
      ],
      policy: "queue",
      idempotencyKey: `voice-seed:${input.sessionId}`,
    });
    // Only the Run admitted for this human input may carry the microphone.
    if (seed.disposition !== "run-queued" || !seed.run)
      throw new OpensteerError({
        code: "conflict",
        reason: "voice-refused",
        message: "The Voice Thread could not take this call.",
      });
    await tx
      .updateTable("runs")
      .set({
        voiceSessionId: input.sessionId,
      })
      .where("id", "=", seed.run.id)
      .execute();
    return {
      busy: false as const,
      ...(await resolveVoiceCall(tx, input.ownerId, input.sessionId))!,
      revokedGrants: seed.revokedGrants,
    };
  });
}
function stopRun(
  tx: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  ownerId: UserId,
  threadId: ThreadId,
  runId: RunId,
) {
  return enqueueRunnerControlInTransaction(tx, links, {
    type: "run.interrupt",
    runId,
    threadId,
    requestedBy: ownerId,
    idempotencyKey: `voice-stop:${runId}`,
  });
}
async function stopLiveRun(
  tx: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  ownerId: UserId,
  threadId: ThreadId,
  runId: RunId,
) {
  await lockCommandIdempotency(tx, ownerId, `voice-stop:${runId}`);
  const run = await tx
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if (!liveRunStatuses.includes(run.status))
    return {
      revokedGrants: [],
    };
  return stopRun(tx, links, ownerId, threadId, runId);
}
export async function stopVoiceCall(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  ownerId: UserId,
  sessionId: string,
) {
  return commitPersonalMutation(database, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`voice:${ownerId}`}, 0))`.execute(tx);
    const call = await resolveVoiceCall(tx, ownerId, sessionId);
    if (!call) return;
    return stopLiveRun(tx, links, ownerId, call.threadId, call.runId);
  });
}
