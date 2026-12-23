import { expect, it } from "vitest";
import { ClaudeContextMeasurement } from "./context-measurement.js";

it("measures main requests, merges cumulative deltas, and uses the earliest mixed TTL", () => {
  const tracker = new ClaudeContextMeasurement();
  const start = {
    type: "stream_event",
    ttft_ms: 100,
    event: {
      type: "message_start",
      message: {
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: 199_990,
          cache_creation_input_tokens: 8,
          output_tokens: 1,
          cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 6 },
        },
      },
    },
  };
  tracker.accept(start, 1_000);
  tracker.accept(
    { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 10 } } },
    2_000,
  );
  tracker.accept({ ...start, parent_tool_use_id: "child", request_sent_wall_ms: 50 }, 3_000);
  expect(tracker.take()).toEqual({
    usedTokens: 200_010,
    measuredAt: 2_000,
    requestStartedAt: 900,
    promptCacheTtlMs: 300_000,
  });
});
it("uses explicit request time, keeps unknown TTL unknown and clears on compaction", () => {
  const tracker = new ClaudeContextMeasurement();
  tracker.accept(
    {
      type: "stream_event",
      request_sent_wall_ms: 123,
      event: { type: "message_start", message: { usage: { input_tokens: 200_000 } } },
    },
    1_000,
  );
  expect(tracker.take()).toMatchObject({ requestStartedAt: 123, promptCacheTtlMs: null });
  tracker.compacted(0, 2_000);
  expect(tracker.take()).toBeNull();
  tracker.compacted(3_787, 3_000);
  expect(tracker.take()).toEqual({
    usedTokens: 3_787,
    measuredAt: 3_000,
    requestStartedAt: null,
    promptCacheTtlMs: null,
  });
});
it("offers each measurement once, and announces one only when a response is whole", () => {
  const tracker = new ClaudeContextMeasurement();
  const frame = (event: object) => ({ type: "stream_event", event });
  expect(
    tracker.accept(
      frame({ type: "message_start", message: { usage: { input_tokens: 10 } } }),
      1_000,
    ),
  ).toBe(false);
  expect(tracker.accept(frame({ type: "message_delta", usage: { output_tokens: 5 } }), 2_000)).toBe(
    true,
  );
  expect(tracker.take()?.usedTokens).toBe(15);
  expect(tracker.take()).toBeNull();
});
it("retains cumulative fields on null deltas and replaces zero values", () => {
  const tracker = new ClaudeContextMeasurement();
  tracker.accept(
    {
      type: "stream_event",
      event: {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 200_000,
            output_tokens: 5,
            cache_creation: { ephemeral_1h_input_tokens: 10 },
          },
        },
      },
    },
    100,
  );
  tracker.accept(
    {
      type: "stream_event",
      event: { type: "message_delta", usage: { input_tokens: null, output_tokens: 0 } },
    },
    200,
  );
  tracker.accept({ type: "result", request_sent_wall_ms: 50 }, 300);
  expect(tracker.take()).toEqual({
    usedTokens: 200_010,
    measuredAt: 200,
    requestStartedAt: null,
    promptCacheTtlMs: 3_600_000,
  });
  tracker.accept(
    {
      type: "stream_event",
      event: { type: "message_start", message: { usage: { input_tokens: 20 } } },
    },
    400,
  );
  expect(tracker.take()).toEqual({
    usedTokens: 20,
    measuredAt: 400,
    requestStartedAt: null,
    promptCacheTtlMs: null,
  });
});

it.each([2_000, null])(
  "keeps the latest request timing %s after a multi-request result",
  (sent) => {
    const tracker = new ClaudeContextMeasurement();
    const start = (tokens: number, requestSent: number | null) => ({
      type: "stream_event",
      ...(requestSent === null ? {} : { request_sent_wall_ms: requestSent }),
      event: {
        type: "message_start",
        message: {
          usage: {
            input_tokens: tokens,
            cache_creation: { ephemeral_5m_input_tokens: 1 },
          },
        },
      },
    });
    tracker.accept(start(100, 100), 200);
    tracker.accept(start(200_000, sent), 3_000);
    tracker.accept(
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 10 } } },
      4_000,
    );
    tracker.accept({ type: "result", request_sent_wall_ms: 100 }, 5_000);
    expect(tracker.take()).toEqual({
      usedTokens: 200_010,
      measuredAt: 4_000,
      requestStartedAt: sent,
      promptCacheTtlMs: 300_000,
    });
  },
);
it("adds how much the model holds once a turn has said, and to every measurement after", () => {
  const tracker = new ClaudeContextMeasurement();
  tracker.holds(1_000_000);
  expect(tracker.take()).toBeNull();
  const measured = new ClaudeContextMeasurement();
  measured.compacted(5, 1);
  expect(measured.take()).not.toHaveProperty("windowTokens");
  measured.holds(200_000);
  expect(measured.take()).toMatchObject({ usedTokens: 5, windowTokens: 200_000 });
  measured.holds(200_000);
  expect(measured.take()).toBeNull();
  const next = new ClaudeContextMeasurement(200_000);
  next.compacted(9, 2);
  expect(next.take()).toMatchObject({ usedTokens: 9, windowTokens: 200_000 });
});
