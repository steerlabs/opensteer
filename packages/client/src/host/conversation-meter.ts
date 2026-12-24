import type { HarnessObservedConnection } from "@opensteer/protocol";
import {
  currentConnectionUsage,
  describeConnectionReset,
  observedAccountConnection,
  type UsageModelScope,
} from "./connection-usage.js";
import type { ThreadSummary } from "./client.js";
import type { MessageOutbox } from "./message-outbox.js";
import { mutationIdempotencyKey } from "./rpc-result.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

/** How close to full: `low` is worth planning around, `out` is about to stop the work. */
export type FillTone = "low" | "ok" | "out";
const fillTone = (percent: number): FillTone =>
  percent >= 90 ? "out" : percent >= 80 ? "low" : "ok";

/** One limit of an account's plan: the session's, the week's, or one model's. */
export interface PlanLimit {
  readonly label: string;
  readonly percent: number;
  /** "Wed 1:35 AM", or null when the provider did not say. */
  readonly resets: string | null;
  readonly tone: FillTone;
}

/** Every limit the account's plan reported that has not reset since. */
export function planLimits(
  connection: HarnessObservedConnection | null,
  now: number = Date.now(),
  model?: UsageModelScope,
): readonly PlanLimit[] {
  if (!connection) return [];
  return (currentConnectionUsage(connection, now, model)?.windows ?? []).map((window) => {
    const percent = Math.round(window.usedPercent);
    return {
      label: window.label.charAt(0).toUpperCase() + window.label.slice(1),
      percent,
      resets: describeConnectionReset(
        { ...connection, usage: { ...connection.usage!, windows: [window] } },
        now,
      ),
      tone: fillTone(percent),
    };
  });
}

/** How full a task's conversation is, and its account's plan. */
export interface ConversationMeter {
  readonly context: {
    /** Null when the engine never said how much the model holds. */
    readonly percent: number | null;
    /** "84k of 200k tokens". */
    readonly words: string;
    readonly tone: FillTone;
  } | null;
  readonly limits: readonly PlanLimit[];
  /** The fullest limit once it is worth planning around. */
  readonly near: PlanLimit | null;
  /** The engine can summarize the conversation when asked. */
  readonly compacts: boolean;
}

/** Null while there is nothing to say: nothing measured yet and no limit near. */
export function conversationMeter(input: {
  readonly context: ThreadSummary["context"];
  readonly placement: ThreadPlacementOption | null;
  /** The next message goes to another engine or account, which holds no conversation yet. */
  readonly moving: boolean;
  readonly model: UsageModelScope;
  readonly now?: number;
}): ConversationMeter | null {
  const { model, placement } = input;
  const measured = input.moving ? null : input.context;
  const limits = planLimits(
    placement?.source?.quota === "windows"
      ? observedAccountConnection(placement.observedConnections)
      : null,
    input.now,
    model,
  );
  const fullest = limits.reduce<PlanLimit | null>(
    (most, limit) => (most && most.percent >= limit.percent ? most : limit),
    null,
  );
  const near = fullest && fullest.tone !== "ok" ? fullest : null;
  if (!measured && !near) return null;
  const holds =
    measured?.windowTokens ??
    placement?.models.find(
      ({ modelId, providerId }) => modelId === model.modelId && providerId === model.providerId,
    )?.contextWindow;
  const percent =
    measured && holds ? Math.min(100, Math.round((measured.usedTokens / holds) * 100)) : null;
  return {
    compacts:
      measured !== null &&
      measured !== undefined &&
      (placement?.commands?.some(({ name }) => name === "compact") ?? false),
    context: measured
      ? {
          percent,
          tone: percent === null ? "ok" : fillTone(percent),
          words: holds
            ? `${tokenCount(measured.usedTokens)} of ${tokenCount(holds)} tokens`
            : `${tokenCount(measured.usedTokens)} tokens`,
        }
      : null,
    limits,
    near,
  };
}

/** Asks the engine to summarize the conversation, once it is done with any reply. */
export async function compactConversation(outbox: MessageOutbox, threadId: string): Promise<void> {
  await outbox.enqueue({
    type: "thread.sendMessage",
    threadId,
    content: [{ type: "text", text: "/compact" }],
    delivery: "queue",
    idempotencyKey: mutationIdempotencyKey("message"),
  });
}

/** "Conversation 27% full", or its tokens where the engine never said how much the model holds. */
export function conversationFullness({
  percent,
  words,
}: NonNullable<ConversationMeter["context"]>): string {
  return percent === null ? `Conversation: ${words}` : `Conversation ${percent}% full`;
}

/** The meter's control in words, as a screen reader says it. */
export function conversationMeterName({ context, near }: ConversationMeter): string {
  return [
    context ? conversationFullness(context) : null,
    near ? `${near.label} limit ${near.percent}% used` : null,
  ]
    .filter(Boolean)
    .join(". ");
}

function tokenCount(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 999_500) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
}
