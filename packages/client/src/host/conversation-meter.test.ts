import { describe, expect, it, vi } from "vitest";
import {
  compactConversation,
  conversationMeter,
  conversationMeterName,
  planLimits,
  type ConversationMeter,
} from "./conversation-meter.js";
import type { MessageOutbox } from "./message-outbox.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

const now = Date.parse("2026-12-22T12:00:00.000Z");
const model = { modelId: "opus", providerId: "anthropic" };
const placement = (over: {
  readonly used?: number;
  readonly commands?: ThreadPlacementOption["commands"];
  readonly contextWindow?: number;
}) =>
  ({
    commands: over.commands ?? [{ kind: "command", name: "compact" }],
    models: [{ ...model, contextWindow: over.contextWindow }],
    observedConnections: [
      {
        connectionSlot: "primary",
        label: "Claude",
        status: "connected",
        usage: {
          limitReached: false,
          observedAt: "2026-12-22T11:00:00.000Z",
          windows: [
            { label: "session", resetsAt: "2026-12-22T15:00:00.000Z", usedPercent: over.used ?? 5 },
            { label: "weekly", resetsAt: null, usedPercent: 20 },
            { label: "elapsed", resetsAt: "2026-12-22T11:30:00.000Z", usedPercent: 99 },
          ],
        },
      },
    ],
    source: { quota: "windows" },
  }) as unknown as ThreadPlacementOption;
const meter = (
  context: { usedTokens: number; windowTokens?: number } | null,
  over: Parameters<typeof placement>[0] = {},
  moving = false,
) => conversationMeter({ context, model, moving, now, placement: placement(over) });

describe("the meter by the message box", () => {
  it("says how full the conversation is, by what the engine or its model list says it holds", () => {
    expect(meter({ usedTokens: 84_400, windowTokens: 200_000 })).toMatchObject({
      compacts: true,
      context: { percent: 42, tone: "ok", words: "84k of 200k tokens" },
      near: null,
    });
    expect(meter({ usedTokens: 920_000 }, { contextWindow: 1_000_000 })?.context).toEqual({
      percent: 92,
      tone: "out",
      words: "920k of 1M tokens",
    });
    expect(meter({ usedTokens: 812 })?.context).toEqual({
      percent: null,
      tone: "ok",
      words: "812 tokens",
    });
  });

  it("offers to compact only where the engine has the command", () => {
    expect(meter({ usedTokens: 1 }, { commands: [] })?.compacts).toBe(false);
  });

  it("stays away until something is measured or a limit is near", () => {
    expect(meter(null)).toBeNull();
    expect(meter(null, { used: 85 })).toMatchObject({
      compacts: false,
      context: null,
      near: { label: "Session", percent: 85, tone: "low" },
    });
    // The conversation measured is not the one another engine will hold.
    expect(meter({ usedTokens: 84_000 }, {}, true)).toBeNull();
  });

  it("names itself in words", () => {
    const shown = meter({ usedTokens: 100_000, windowTokens: 200_000 }, { used: 93 });
    expect(conversationMeterName(shown as ConversationMeter)).toBe(
      "Conversation 50% full. Session limit 93% used",
    );
  });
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

it("lists every limit that still stands, with when it resets", () => {
  expect(
    planLimits(placement({}).observedConnections[0]!, now).map(({ label, percent, resets }) => [
      label,
      percent,
      resets === null,
    ]),
  ).toEqual([
    ["Session", 5, false],
    ["Weekly", 20, true],
  ]);
  expect(planLimits(null, now)).toEqual([]);
});
