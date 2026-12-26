import { expect, it } from "vitest";
import { shortenDirectResult } from "./engine-tool-results.js";
import { executionResultBytes, jsonBytes } from "./engine-protocol.js";
import { readsAnswers } from "./plugin-executions.js";
import type { AgentCaller } from "../mcp/agent-caller.js";

const call = (path: string, value: unknown) => ({ path, ok: true, value });
const direct = (value: unknown) => ({ status: "completed", execution: { ok: true, value } });
const long = Array.from({ length: 3_000 }, (_, id) => ({ id, subject: `Update ${id}` }));
type Shortened = { next?: string; execution: { value: ReturnType<typeof call> } };

it("keeps the start of an answer longer than a call returns, and says that it is one", () => {
  const result = shortenDirectResult(direct(call("mail.list", long)), executionResultBytes);
  const { next, execution } = result as Shortened;
  const { value } = execution.value;
  expect(execution.value).toMatchObject({ shortened: true });
  expect(value).toMatchObject({ bytes: jsonBytes(long) });
  expect((value as { start: string }).start).toMatch(/^\[\{"id":0,"subject":"Update 0"\}/u);
  expect(next).toContain("Never repeat a write");
  expect(jsonBytes(result)).toBeLessThan(executionResultBytes);
});

it("leaves the short answers of a batch whole", () => {
  const short = call("mail.count", 3_000);
  const refused = { path: "mail.send", ok: false, error: { kind: "UnknownTool" } };
  const result = shortenDirectResult(
    direct([call("mail.list", long), short, refused]),
    executionResultBytes,
  ) as { next: string; execution: { value: unknown[] } };
  expect(result.execution.value[0]).toHaveProperty("shortened", true);
  expect(result.execution.value.slice(1)).toEqual([short, refused]);
  // One of them did not run, and what is said of all of them has to be true of it.
  expect(result.next).toContain("own ok says whether it worked");
});

it("cuts only the longest answers, as many as it takes", () => {
  const sized = (bytes: number) => call(`mail.${bytes}`, "x".repeat(bytes));
  const cut = (...sizes: number[]) => {
    const result = shortenDirectResult(direct(sizes.map(sized)), executionResultBytes) as {
      execution: { value: { shortened?: true }[] };
    };
    expect(jsonBytes(result)).toBeLessThanOrEqual(executionResultBytes);
    return result.execution.value.map(({ shortened }) => shortened === true);
  };
  expect(cut(60_000, 20_000)).toEqual([true, false]);
  expect(cut(20_000, 30_000, 15_000)).toEqual([false, true, false]);
  // With the start of the longest, the other two would be just too much.
  expect(cut(20_000, 30_000, 25_000)).toEqual([false, true, true]);
  expect(cut(30_000, 30_000, 5_000)).toEqual([true, true, false]);
  expect(cut(40_000, 39_000, 35_000, 3_000)).toEqual([true, true, false, false]);
});

it("fits a full batch as the engine reports it, and never cuts a character in two", () => {
  const path = `tools["local-messages-105bc746"].${"read_conversation_".repeat(4)}messages`;
  const calls = Array.from({ length: 100 }, () => call(path, '\u{1f4ec}"'.repeat(9_000)));
  const batch = direct(calls);
  const result = shortenDirectResult(
    {
      ...batch,
      execution: {
        ...batch.execution,
        toolCalls: calls.map(() => ({ name: path, outcome: "success", durationMs: 1_234 })),
      },
    },
    executionResultBytes,
  );
  expect(jsonBytes(result)).toBeLessThanOrEqual(executionResultBytes);
  // PostgreSQL refuses half a character in anything recorded.
  const { value } = (result as { execution: { value: { value: { start: string } }[] } }).execution;
  expect(value.every(({ value: { start } }) => start.length > 0 && start.isWellFormed())).toBe(
    true,
  );
  const odd = shortenDirectResult(direct(call("a", `a${"\u{1f4ec}".repeat(30_000)}`)), 48_000);
  expect(JSON.stringify(odd)).not.toMatch(/\\ud[89a-f]/iu);
});

it("gives up when something other than an answer is too long", () => {
  const refused = { path: "mail.send", ok: false, error: { message: "x".repeat(60_000) } };
  expect(shortenDirectResult(direct(refused), executionResultBytes)).toBeUndefined();
  expect(shortenDirectResult({ status: "failed" }, executionResultBytes)).toBeUndefined();
});

it("is for an agent that reads the answer, never for a program or plugin that computes with it", () => {
  const caller = (kind: AgentCaller["kind"], principalKind?: "mcp" | "chat" | "plugin") =>
    ({ kind, agentConnection: principalKind ? { principalKind } : null }) as never;
  expect(readsAnswers(caller("run"))).toBe(true);
  expect(readsAnswers(caller("connection", "mcp"))).toBe(true);
  expect(readsAnswers(caller("connection", "chat"))).toBe(true);
  expect(readsAnswers(caller("connection", "plugin"))).toBe(false);
  expect(readsAnswers(caller("program"))).toBe(false);
});
