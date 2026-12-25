import { expect, it, vi } from "vitest";
import { compactConversation, conversationRoom } from "./conversation-room.js";
import type { MessageOutbox } from "./message-outbox.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

const chosen = {
  harnessInstanceId: "claude",
  modelSelection: { modelId: "opus", options: {}, providerId: "anthropic" },
};
type Thread = Parameters<typeof conversationRoom>[0];
const room = (
  over: object,
  { commands = ["compact"], contextWindow }: { commands?: string[]; contextWindow?: number } = {},
) =>
  conversationRoom(
    {
      ...chosen,
      accessMode: "full-access",
      environmentId: "env",
      status: "idle",
      ...over,
    } as unknown as Thread,
    [
      {
        ...chosen,
        commands: commands.map((name) => ({ kind: "command", name })),
        environmentId: "env",
        models: [{ ...chosen.modelSelection, contextWindow }],
      } as unknown as ThreadPlacementOption,
    ],
  );

it("says how full the conversation is, by what the engine or its model list says it holds", () => {
  expect(room({ context: { usedTokens: 84_400, windowTokens: 200_000 } })).toEqual({
    compacts: true,
    fullness: "Conversation 42% full",
  });
  expect(room({ context: { usedTokens: 920_000 } }, { contextWindow: 1_000_000 })?.fullness).toBe(
    "Conversation 92% full",
  );
  expect(room({ context: { usedTokens: 220_000, windowTokens: 200_000 } })?.fullness).toBe(
    "Conversation 100% full",
  );
  expect(room({ context: { usedTokens: 84_400 } })?.fullness).toBe("Conversation: 84k tokens");
});

it("offers to compact only where the engine has the command", () => {
  const context = { usedTokens: 1, windowTokens: 200_000 };
  expect(room({ context }, { commands: ["review"] })?.compacts).toBe(false);
});

it("says nothing of a conversation nobody measured, that ended, or that another engine takes over", () => {
  const context = { usedTokens: 84_000, windowTokens: 200_000 };
  expect(room({ context: null })).toBeNull();
  expect(room({ context, status: "archived" })).toBeNull();
  expect(room({ context, nextExecution: { ...chosen, harnessInstanceId: "codex" } })).toBeNull();
});

it("asks the engine to summarize once it is done with any reply", async () => {
  const enqueue = vi.fn<MessageOutbox["enqueue"]>().mockResolvedValue("local");
  await compactConversation({ enqueue } as unknown as MessageOutbox, "thr_1");
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      content: [{ type: "text", text: "/compact" }],
      delivery: "queue",
      threadId: "thr_1",
      type: "thread.sendMessage",
    }),
  );
});
