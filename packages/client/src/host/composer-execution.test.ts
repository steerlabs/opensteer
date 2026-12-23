import { createId, ModelSelectionSchema, type ThreadAccessMode } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  engineAccessMode,
  executionChangeLabel,
  keptPick,
  lastOutboxExecution,
  messageExecution,
  nextTaskExecution,
  pickedExecution,
  pickExecution,
} from "./composer-execution.js";
import type { ExecutionSelection } from "./execution-preferences.js";
import type { StoredMessage } from "./message-outbox.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

const selection = (account: string, modelId: string): ExecutionSelection => ({
  environmentId: "home",
  harnessInstanceId: account,
  modelSelection: ModelSelectionSchema.parse({ modelId, options: {}, providerId: "lab" }),
});
const claude = selection("claude", "opus");
const muse = selection("muse", "spark");
const placement = (account: string, accessModes: readonly ThreadAccessMode[] | null) =>
  ({
    accessModes,
    environmentId: "home",
    harnessInstanceId: account,
    models: [],
  }) as unknown as ThreadPlacementOption;
const all = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
const placements = [placement("claude", all), placement("muse", ["approval-required", "auto"])];
const thread = { ...claude, accessMode: "full-access" as ThreadAccessMode };

describe("the mode an engine would run in", () => {
  it("keeps the task's, else takes the strictest one, and never a wider one", () => {
    expect(engineAccessMode("auto", { accessModes: ["auto"] })).toBe("auto");
    expect(engineAccessMode("full-access", { accessModes: ["auto", "approval-required"] })).toBe(
      "approval-required",
    );
    expect(engineAccessMode("approval-required", { accessModes: ["full-access"] })).toBeNull();
    expect(engineAccessMode("approval-required", { accessModes: null })).toBe("approval-required");
  });
});

describe("a pick", () => {
  it("is the draft's alone, with the mode it changes, and leaves again when picked back", () => {
    const next = nextTaskExecution(thread);
    const pick = pickExecution(next, undefined, muse, placements)!;
    expect(pick).toEqual({ selection: muse, accessMode: "approval-required" });
    expect(messageExecution(pick)).toEqual({
      harnessInstanceId: "muse",
      modelSelection: muse.modelSelection,
      accessMode: "approval-required",
    });
    expect(pickedExecution(next, pick)).toEqual({
      selection: muse,
      accessMode: "approval-required",
    });
    expect(keptPick(pickExecution(next, pick, claude, placements)!)).toBeUndefined();
  });

  it("says nothing of a mode it does not change, so another device's change stands", () => {
    const next = nextTaskExecution({ ...thread, accessMode: "auto" });
    expect(messageExecution(pickExecution(next, undefined, muse, placements)!)).not.toHaveProperty(
      "accessMode",
    );
  });

  it("is not made when the engine only offers more access than the task has", () => {
    const next = nextTaskExecution({ ...thread, accessMode: "approval-required" });
    expect(pickExecution(next, undefined, muse, [placement("muse", ["full-access"])])).toBeNull();
  });

  it("keeps clearing the context apart from the AI", () => {
    const next = nextTaskExecution(thread);
    expect(pickExecution(next, { freshContext: true }, claude, placements)).toEqual({
      freshContext: true,
    });
  });
});

describe("what a message without a pick runs on", () => {
  const threadId = createId("thread");
  const waiting = (key: string, phase: StoredMessage["phase"], picked?: ExecutionSelection) =>
    ({
      localId: key,
      phase,
      command: {
        type: "thread.sendMessage",
        threadId,
        idempotencyKey: key,
        content: [],
        delivery: "auto",
        ...(picked ? { execution: messageExecution({ selection: picked }) } : {}),
      },
    }) as unknown as StoredMessage;

  it("follows the last pick ahead of it: on this device, then at the Home, then the task's", () => {
    const atHome = messageExecution({ selection: muse, accessMode: "auto" })!;
    const queued = { ...thread, nextExecution: atHome };
    expect(nextTaskExecution(queued)).toEqual({ selection: muse, accessMode: "auto" });
    const messages = [
      waiting("a", "waiting", muse),
      waiting("b", "sending", claude),
      waiting("c", "waiting"),
    ];
    expect(nextTaskExecution(queued, lastOutboxExecution(messages, threadId)).selection).toEqual(
      claude,
    );
    // A pick queued earlier is not this device's concern in another task.
    expect(lastOutboxExecution(messages, createId("thread"))).toBeNull();
  });

  it("does not follow a message that will not run as it is", () => {
    const messages = [waiting("a", "waiting", muse), waiting("b", "rejected", claude)];
    expect(lastOutboxExecution(messages, threadId)?.harnessInstanceId).toBe("muse");
    expect(lastOutboxExecution([waiting("b", "restoring", claude)], threadId)).toBeNull();
  });
});

describe("the transcript's line", () => {
  it("names both engines, or the new session of one", () => {
    const handoff = (from: string | null, to: string | null) =>
      executionChangeLabel({ kind: "handoff", from, to, messageCount: 4 });
    expect(handoff("claude-code", "codex")).toBe("Claude Code to Codex");
    expect(handoff("codex", "codex")).toBe("New Codex session");
    expect(handoff(null, null)).toBe("New session");
    expect(executionChangeLabel({ kind: "model", model: "Opus", effort: "High" })).toBe(
      "Model · Opus · Reasoning · High",
    );
  });
});
