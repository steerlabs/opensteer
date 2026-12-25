import { nextTaskExecution } from "./composer-execution.js";
import type { ThreadSummary } from "./client.js";
import type { MessageOutbox } from "./message-outbox.js";
import { placementForSelection } from "./model-catalog.js";
import { mutationIdempotencyKey } from "./rpc-result.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

export interface ConversationRoom {
  /** The engine can summarize the conversation when asked. */
  readonly compacts: boolean;
  /** "Conversation 27% full", or its tokens where nobody said how much the model holds. */
  readonly fullness: string;
}

/** How full a task's conversation is, or null while its next message has none measured. */
export function conversationRoom(
  thread: Pick<
    ThreadSummary,
    | "accessMode"
    | "context"
    | "environmentId"
    | "harnessInstanceId"
    | "modelSelection"
    | "nextExecution"
    | "status"
  >,
  placements: readonly ThreadPlacementOption[],
): ConversationRoom | null {
  const { context } = thread;
  if (!context || thread.status === "archived") return null;
  const { selection } = nextTaskExecution(thread);
  // Another engine or account holds no conversation yet.
  if (selection.harnessInstanceId !== thread.harnessInstanceId) return null;
  const placement = placementForSelection(placements, selection);
  const { modelId, providerId } = selection.modelSelection;
  const holds =
    context.windowTokens ??
    placement?.models.find((model) => model.modelId === modelId && model.providerId === providerId)
      ?.contextWindow;
  return {
    compacts: placement?.commands?.some(({ name }) => name === "compact") ?? false,
    fullness: holds
      ? `Conversation ${Math.min(100, Math.round((context.usedTokens / holds) * 100))}% full`
      : `Conversation: ${tokenCount(context.usedTokens)} tokens`,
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

function tokenCount(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 999_500) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
}
