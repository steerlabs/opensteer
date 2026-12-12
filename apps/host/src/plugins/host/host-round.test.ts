import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import type { PluginExecutionRecord } from "@opensteer/database";
import { expect, test } from "vitest";
import type { AgentCaller } from "../../mcp/agent-caller.js";
import {
  directMcpResultBytes,
  executionResultBytes,
  interactionBytes,
  jsonBytes,
} from "../engine-protocol.js";
import { completed, interrupted } from "./host-calls.js";
import {
  HostWaits,
  interaction,
  publicRound,
  questions,
  recordAnswer,
  slot,
  type Round,
} from "./host-round.js";
import type { HostTool } from "./host-tools.js";

const row = {
  id: "one",
  ownerUserId: "person",
  caller: "run",
  mode: "ask",
  requestId: "request",
} as PluginExecutionRecord;
const tool = {
  app: { id: "notes", version: 1, generation: 2, host: { build: "a".repeat(64) } },
  tool: { name: "write" },
  readOnly: false,
  selection: "one",
} as HostTool;
const round = (): Round => ({
  slots: [slot("tools.notes.write", { text: "approve this" }, tool)],
  batch: false,
  program: false,
  remainingMs: 1000,
});

test("authenticated waits bind the person, plugin, active version and build, tool and exact inputs", async () => {
  const state = round();
  const waits = new HostWaits(
    new AesGcmSecretVault(new StaticEncryptionKeyProvider(new Map([[1, Buffer.alloc(32, 4)]]), 1)),
  );
  const record = publicRound(tool.app, state, 0);
  const hostCall = await waits.save(row, record, state, {} as AgentCaller);
  expect(JSON.stringify(hostCall)).not.toContain("approve this");
  expect((await waits.open({ ...row, hostCall })).round).toEqual(state);
  for (const change of [
    { plugin: "other" },
    { version: 2 },
    { build: "b".repeat(64) },
    { calls: [{ ...record.calls[0]!, tool: "erase" }] },
    { calls: [{ ...record.calls[0]!, inputDigest: "changed" }] },
  ]) {
    await expect(
      waits.open({ ...row, hostCall: { ...hostCall, ...change } }),
    ).rejects.toMatchObject({ reason: "context-changed" });
  }
  await expect(
    waits.open({ ...row, hostCall, ownerUserId: "other" as typeof row.ownerUserId }),
  ).rejects.toMatchObject({ reason: "context-changed" });
});

test("only the current interaction can advance an approval or a question; decline ends the slot", () => {
  const state = round();
  const approval = interaction(row, state, 0, 1000);
  expect(() => recordAnswer(row, state, { action: "accept" })).toThrow();
  recordAnswer({ ...row, interactionId: approval.interaction.requestId }, state, {
    action: "accept",
  });
  const call = state.slots[0]!;
  expect(call.approval).toBe(row.requestId);
  expect(call.review).toBe(false);
  const form = {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: "Name?",
      requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    },
  };
  call.pending = questions({
    resultType: "input_required",
    requestState: "signed",
    inputRequests: { a: form, b: form },
  });
  const next = interaction(row, state, 0, 1000, "a");
  recordAnswer({ ...row, interactionId: next.interaction.requestId }, state, {
    action: "accept",
    content: { name: "new" },
  });
  expect(call.answers).toEqual({ a: { action: "accept", content: { name: "new" } } });
  const last = interaction(row, state, 0, 1000, "b");
  recordAnswer({ ...row, interactionId: last.interaction.requestId }, state, { action: "decline" });
  expect(call.outcome).toMatchObject({ ok: false, error: { code: "declined_by_person" } });
});
test("an abandoned send and a never-sent call are different outcomes", () => {
  const record = publicRound(tool.app, round(), 2);
  expect(interrupted({ ...row, hostCall: record }).state).toBe("cancelled");
  const sent = { ...record, sentAt: new Date().toISOString() };
  expect(interrupted({ ...row, hostCall: sent }).reason).toContain("outcome-unknown");
  expect(
    interrupted({
      ...row,
      hostCall: { ...sent, calls: sent.calls.map((c) => ({ ...c, readOnly: true })) },
    }).reason,
  ).toContain("contact-lost");
});
test("result and interaction limits count UTF-8 bytes including their envelopes", () => {
  for (const max of [executionResultBytes, directMcpResultBytes]) {
    const result = {
      status: "completed",
      execution: { ok: true, toolCalls: [], value: "" },
      ...(max === directMcpResultBytes ? { hostPresentation: "mcp" as const } : {}),
    };
    result.execution.value = "x".repeat(max - jsonBytes(result));
    expect(completed(row, result, []).state).toBe("completed");
    result.execution.value += "🚩";
    expect(completed(row, result, []).state).toBe("interrupted");
  }
  const state = round();
  state.slots[0]!.input = JSON.stringify({ text: "🚩".repeat(interactionBytes / 3) });
  expect(() => interaction(row, state, 0, 1000)).toThrow(/too large/iu);
  expect(() => questions({ requestState: "x".repeat(interactionBytes) })).toThrow(/too large/iu);
});
