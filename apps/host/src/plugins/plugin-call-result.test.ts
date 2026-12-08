import { PluginCallResultSchema, type PluginCallResult } from "@opensteer/protocol";
import type { OpensteerToolResult } from "apps";
import { expect, expectTypeOf, it } from "vitest";
import { pluginCallAnswer, pluginCallReceipt } from "./plugin-call-result.js";

/** The engine's answer to one sandbox tool call. */
const engine = (outcome: Record<string, unknown>, ok = true) => ({
  status: "completed",
  execution: { ok, value: { path: "tools.suggestions.get", ...outcome }, toolCalls: [] },
});
const row = (fields: Partial<Parameters<typeof pluginCallReceipt>[0]>) => ({
  state: "completed",
  contactLostAt: null,
  result: null,
  reason: null,
  ...fields,
});

it("answers a read and a write with the same shape: the tool's value", () => {
  const value = { setup: "done", items: [] };
  const read = pluginCallAnswer(engine({ ok: true, value }));
  const write = pluginCallReceipt(row({ result: { data: engine({ ok: true, value }) } }));
  expect(read).toEqual({ status: "completed", value });
  expect(write).toEqual(read);
  // A server tool's value is its structuredContent, else its content.
  expect(pluginCallAnswer({ content: [], structuredContent: { pong: true } })).toEqual({
    status: "completed",
    value: { pong: true },
  });
  const content = [{ type: "text", text: "pong" }];
  expect(pluginCallAnswer({ content })).toEqual({ status: "completed", value: content });
  expect(pluginCallReceipt(row({ result: { data: { content } } }))).toEqual({
    status: "completed",
    value: content,
  });
  for (const answer of [read, write]) expect(PluginCallResultSchema.parse(answer)).toEqual(answer);
});

it("keeps a write that may have taken effect unknown, never failed or completed", () => {
  const lost = new Date();
  const completed = { data: engine({ ok: true, value: 1 }) };
  expect(pluginCallReceipt(row({ contactLostAt: lost, result: completed }))).toEqual({
    status: "unknown",
    reason: expect.stringContaining("may have taken effect"),
  });
  expect(
    pluginCallReceipt(row({ state: "interrupted", reason: "Plugin program interrupted." })),
  ).toEqual({ status: "unknown", reason: "Plugin program interrupted." });
  expect(pluginCallReceipt(row({ state: "failed", contactLostAt: lost, reason: "Lost." }))).toEqual(
    { status: "unknown", reason: "Lost." },
  );
  // A server or Home tool whose own answer was lost reads unknown as well.
  const answerLost = { code: "outcome_unknown", message: "No answer came back.", next: "Read." };
  expect(pluginCallAnswer(engine({ ok: false, error: answerLost }))).toEqual({
    status: "unknown",
    reason: "No answer came back.",
  });
});

it("carries a refusal's code and reason, and a failure's reason", () => {
  const blocked = { code: "not_found", message: "That item is unavailable.", next: "Look again." };
  const refused = { status: "refused", code: "not_found", reason: blocked.message };
  expect(pluginCallAnswer(engine({ ok: false, error: blocked }))).toEqual(refused);
  expect(
    pluginCallReceipt(
      row({ state: "failed", result: { data: engine({ ok: false, error: blocked }) } }),
    ),
  ).toEqual(refused);
  expect(
    pluginCallAnswer({
      isError: true,
      content: [{ type: "text", text: "Denied" }],
      structuredContent: { error: { code: "permission_denied", message: "Not allowed." } },
    }),
  ).toEqual({ status: "refused", code: "permission_denied", reason: "Not allowed." });
  expect(pluginCallAnswer({ isError: true, content: [{ type: "text", text: "Boom" }] })).toEqual({
    status: "failed",
    reason: "Boom",
  });
  expect(pluginCallAnswer(engine({}, false))).toEqual({
    status: "failed",
    reason: "The plugin call failed.",
  });
  // The Home settled it failed: an answer inside never reads as completed.
  expect(
    pluginCallReceipt(row({ state: "failed", result: { data: engine({ ok: true, value: 1 }) } })),
  ).toEqual({ status: "failed", reason: "The plugin call failed." });
  expect(pluginCallReceipt(row({ state: "expired", reason: "Nobody answered." }))).toEqual({
    status: "failed",
    reason: "Nobody answered.",
  });
});

it("says a call still running or waiting for the person is pending", () => {
  for (const state of ["running", "waiting", "answered"])
    expect(pluginCallReceipt(row({ state }))).toMatchObject({ status: "pending" });
  expect(pluginCallAnswer({ status: "approval-required" })).toMatchObject({ status: "pending" });
});

it("is what plugin code's own ctx.opensteer.tools.call says it answers", () => {
  expectTypeOf<PluginCallResult>().toExtend<OpensteerToolResult>();
});
