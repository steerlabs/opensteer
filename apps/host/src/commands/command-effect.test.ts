import { createId, OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import { hostApi } from "@opensteer/protocol";
import { commandTable, type CommandRow, type CommandType } from "@opensteer/protocol/command-table";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { commandResultReceipts, runCommandEffect, type CommandAttempts } from "./command-effect.js";

// These commands complete when they return their typed receipt. The status describes a
// separate resource, authentication flow, or approved command with its own outcome.
const completedOnReply: Partial<Record<CommandType, string>> = {
  "thread.start": "The task and its first message were accepted.",
  "thread.create": "The task was opened. Its status is its lifecycle.",
  "thread.rename": "The task was renamed. Its lifecycle is independent of the rename.",
  "thread.icon.set": "The icon was saved. The returned status is the task's lifecycle.",
  "thread.chat.set": "The task was made a chat or not. The status is the task's lifecycle.",
  "thread.group.set": "The task's group was saved. The returned status is the task's lifecycle.",
  "thread.place": "The task was placed. The returned status is the task's lifecycle.",
  "thread.inputQueue.resume": "The queue was resumed. The status is the task's lifecycle.",
  "thread.limitRecovery.set": "The schedule was saved. The status is the task's lifecycle.",
  "thread.sendMessage": "The message was accepted. The returned Run can still fail.",
  "assignment.cancel":
    "The assignment cancellation was recorded. Its worker has its own lifecycle.",
  "thread.execution.update": "Execution settings were saved. The status is the task's lifecycle.",
  "thread.done.set": "The task's done flag was saved. Task status describes the resulting task.",
  "thread.access.update": "Access was saved. The returned status describes the task.",
  "request.command.approve":
    "This is the person's approval RPC. It carries the inner receipt as-is.",
  "harness.authentication.begin": "Starts an authentication flow. Its state is the output.",
  "harness.authentication.submit": "Answers an authentication step. Its state is the output.",
  "harness.authentication.logout":
    "Requests logout. The authentication envelope is its own UI state.",
  "harness.authentication.cancel": "Cancels the authentication flow. Its state is the output.",
  "harness.mcpServer.signIn": "Starts an authentication flow. Its state is the output.",
  "plugins.hosted.inspect":
    "Inspection completed. The returned status belongs to the hosted release.",
  "plugin.authorization.return": "Reconciles an OAuth return. The OAuth state is the output.",
  "plugin.authorization.cancel": "Ends an OAuth attempt and returns its state.",
  "channel.connection.create": "The connection was created. Provider readiness is separate.",
  "channel.connection.computer.create":
    "The connection was created. Computer readiness is separate.",
  "trigger.create": "The automation was created. Its status is the automation's lifecycle.",
  "trigger.update": "The automation was updated. Its status is the automation's lifecycle.",
  "trigger.status.set": "The automation status was changed to the requested value.",
  "trigger.reschedule": "The next firing was saved. The automation keeps its current status.",
  "trigger.run": "The occurrence was accepted. It has its own execution outcome.",
};

function* commandResultVariants(schema: z.ZodType): Generator<z.ZodType> {
  if (schema instanceof z.ZodUnion) {
    for (const option of schema.options) yield* commandResultVariants(option as z.ZodType);
  } else yield schema;
}

function hasOutcomeProperty(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const { properties } = schema as { properties?: Record<string, unknown> };
  if (properties && ("status" in properties || "outcome" in properties || "failed" in properties))
    return true;
  return Object.values(schema).some(hasOutcomeProperty);
}

it("requires an explicit receipt rule for command outputs that carry a status or outcome", () => {
  const commands = new Set<string>();
  for (const variant of commandResultVariants(hostApi["commands.dispatch"].success)) {
    const [type] = variant._zod.propValues?.type ?? [];
    if (
      typeof type === "string" &&
      Object.hasOwn(commandTable, type) &&
      (hasOutcomeProperty(z.toJSONSchema(variant, { io: "input", unrepresentable: "any" })) ||
        type === "plugins.server.install" ||
        type === "thread.stop.recheck" ||
        type === "browser.sign-in.copy")
    )
      commands.add(type);
  }
  expect([...commands].sort()).toEqual(
    [...Object.keys(commandResultReceipts), ...Object.keys(completedOnReply)].sort(),
  );
});

const outside = commandTable["machine.revoke"] as CommandRow;
const database = commandTable["harness.rename"] as CommandRow;
const attempt = {
  requestedBy: "usr_owner" as never,
  callerKey: "connection:conn_1",
  connectionId: "conn_1",
  type: "machine.revoke",
  idempotencyKey: "k",
};

/** Attempts kept in memory, with the last admission run where the attempt is recorded. */
function recorded() {
  const states = new Map<string, string>();
  const attempts: CommandAttempts = {
    begin: async (_input, readmit) => {
      await readmit?.({} as never);
      const id = `cat_${states.size + 1}`;
      states.set(id, "running");
      return { kind: "begun", id };
    },
    settle: async (id, state) => {
      states.set(id, state);
    },
  };
  return { attempts, states };
}

describe("the one way a command acts (G4)", () => {
  it("records only the accepted install phase without Runner details or commands", async () => {
    const { attempts } = recorded();
    const type = "harness.install";
    const output = {
      type,
      install: { status: "installing", detail: "Private local path", manualCommand: "Do not copy" },
    };
    const effect = await runCommandEffect({
      row: commandTable[type] as CommandRow,
      attempts,
      attempt: { ...attempt, type },
      act: async () => output,
    });
    expect(effect).toEqual({
      status: "done",
      output,
      receipt: { status: "done", result: { type, install: { status: "installing" } } },
    });
  });

  it("records an outside command before it acts and settles what is known of it", async () => {
    const { attempts, states } = recorded();
    expect(
      await runCommandEffect({ row: outside, attempts, attempt, act: async () => "ok" }),
    ).toEqual({ status: "done", output: "ok" });
    // An error after the effect may have happened: unknown, never failed.
    const after = await runCommandEffect({
      row: outside,
      attempts,
      attempt,
      act: async () => {
        throw new OpensteerError({ code: "conflict", message: "The computer went away" });
      },
    });
    expect(after.status).toBe("unknown");
    // Only an error marked where it was raised, before anything was sent, is a failure.
    const before = await runCommandEffect({
      row: outside,
      attempts,
      attempt,
      act: async () => {
        throw raisedBeforeEffect(new OpensteerError({ code: "conflict", message: "Not there" }));
      },
    });
    expect(before.status).toBe("failed");
    expect([...states.values()]).toEqual(["done", "unknown", "failed"]);
  });

  it("acts only after its last admission, which records nothing when it refuses (G3)", async () => {
    const { attempts, states } = recorded();
    const act = vi.fn(async () => "ok");
    const refusal = new OpensteerError({ code: "forbidden", message: "Access changed" });
    await expect(
      runCommandEffect({
        row: outside,
        attempts,
        attempt,
        readmit: async () => {
          throw refusal;
        },
        act,
      }),
    ).rejects.toBe(refusal);
    expect(act).not.toHaveBeenCalled();
    expect(states.size).toBe(0);
  });

  it("keeps an install receipt with the effect, its warnings cut", async () => {
    const { attempts } = recorded();
    const settle = vi.spyOn(attempts, "settle");
    const output = {
      type: "plugins.install",
      result: {
        status: "installed",
        pluginId: "pets",
        warnings: ["x".repeat(199) + "😀", ...Array.from({ length: 16 }, () => "x".repeat(204))],
      },
    };
    const effect = await runCommandEffect({
      row: outside,
      attempts,
      attempt: { ...attempt, type: output.type },
      act: async () => output,
    });
    const receipt = {
      status: "done",
      result: {
        type: "plugins.install",
        result: {
          status: "installed",
          pluginId: "pets",
          warnings: ["x".repeat(199) + "�", ...Array.from({ length: 15 }, () => "x".repeat(200))],
        },
      },
    };
    expect(effect).toEqual({ status: "done", output, receipt });
    expect(settle).toHaveBeenCalledExactlyOnceWith("cat_1", "done", receipt);
  });

  it.each([
    [{ type: "tab.close", closed: ["tab-a"], failed: [{}] }, "unknown", "partial"],
    [{ type: "tab.close", closed: [], failed: [{}] }, "failed", undefined],
    [
      { type: "tab.group.close", closed: ["tab-a"], failed: [], groupClosed: false },
      "unknown",
      "partial",
    ],
    [{ type: "browser.password-sign-in.respond", status: "pending" }, "unknown", "pending"],
    [{ type: "browser.password-sign-in.respond", status: "declined" }, "failed", undefined],
    [{ type: "browser.password-sign-in.respond", status: "cancelled" }, "unknown", "unconfirmed"],
    [{ type: "browser.password-sign-in.respond", status: "withdrawn" }, "unknown", "unconfirmed"],
    [{ type: "browser.password-sign-in.respond", status: "fulfilled" }, "done", undefined],
  ] as const)("records the evidence in %j as %s", async (output, status, progress) => {
    const { attempts, states } = recorded();
    const effect = await runCommandEffect({
      row: outside,
      attempts,
      attempt: { ...attempt, type: output.type },
      act: async () => output,
    });
    expect(effect.status).toBe(status);
    expect([...states.values()]).toEqual([status]);
    if (progress) expect(effect).toMatchObject({ receipt: { progress: { kind: progress } } });
  });

  it.each([
    [
      { type: "access.set", outcome: "conflict" },
      "The access rule changed before this command ran.",
    ],
    [
      {
        type: "browser.session.sign-in",
        outcome: {
          status: "problem",
          problem: "chrome-offline",
          site: "https://example.test",
          sourceName: "Private",
        },
      },
      "The Chrome sign-in was not copied.",
    ],
  ])("settles a confirmed returned refusal for $type as failed", async (output, message) => {
    const { attempts, states } = recorded();
    const effect = await runCommandEffect({
      row: outside,
      attempts,
      attempt: { ...attempt, type: output.type },
      act: async () => output,
    });
    expect(effect).toMatchObject({ status: "failed", receipt: { message } });
    expect([...states.values()]).toEqual(["failed"]);
  });

  it("records no attempt for a database-only command, whose own refusal is a failure", async () => {
    const { attempts, states } = recorded();
    const refused = await runCommandEffect({
      row: database,
      attempts,
      attempt,
      act: async () => {
        throw new OpensteerError({ code: "conflict", message: "Changed meanwhile" });
      },
    });
    expect(refused.status).toBe("failed");
    // A commit lost on the way may have happened.
    const lost = await runCommandEffect({
      row: database,
      attempts,
      attempt,
      act: async () => {
        throw new Error("The database went away mid-commit");
      },
    });
    expect(lost.status).toBe("unknown");
    expect(states.size).toBe(0);
  });

  it("sends a key once: running or unknown before, it answers unknown and does not act (K1)", async () => {
    for (const state of ["running", "unknown"] as const) {
      const act = vi.fn(async () => "ok");
      const attempts: CommandAttempts = {
        begin: async () => ({ kind: "prior", state }),
        settle: async () => {
          throw new Error("nothing to settle");
        },
      };
      expect((await runCommandEffect({ row: outside, attempts, attempt, act })).status).toBe(
        "unknown",
      );
      expect(act).not.toHaveBeenCalled();
    }
    // Done: the handler's own lookup answers, and no attempt is settled.
    const settle = vi.fn(async () => undefined);
    expect(
      await runCommandEffect({
        row: outside,
        attempts: { begin: async () => ({ kind: "prior", state: "done" }), settle },
        attempt,
        act: async () => "replayed",
      }),
    ).toEqual({ status: "done", output: "replayed" });
    expect(settle).not.toHaveBeenCalled();
  });

  it.each([
    { type: "plugins.server.install", version: 2 },
    { type: "thread.stop.recheck", proven: false },
  ])("replays $type without consulting the current state", async (result) => {
    const act = vi.fn();
    const receipt = { status: "done", result } as const;
    expect(
      await runCommandEffect({
        row: commandTable["plugins.server.install"] as CommandRow,
        attempt: { ...attempt, type: result.type },
        attempts: {
          begin: async () => ({ kind: "prior", state: "done", outcome: receipt }),
          settle: vi.fn(),
        },
        act,
      }),
    ).toEqual({ status: "done", output: result, receipt });
    expect(act).not.toHaveBeenCalled();
  });

  it("settles a sign-in copy as unknown when nobody knows of one site's storage, and says of each", async () => {
    const { attempts, states } = recorded();
    const type = "browser.sign-in.copy";
    const effect = await runCommandEffect({
      row: commandTable[type] as CommandRow,
      attempt: { ...attempt, type },
      attempts,
      act: async () => ({
        type,
        copied: 3,
        skipped: [{ site: "https://github.io", reason: "unsupported" }],
        storage: [
          { site: "https://lost.example", reason: "unknown" },
          { site: "https://open.example", reason: "open" },
          { site: "https://key.example", reason: "may-ask-again" },
        ],
      }),
    });
    expect([...states.values()]).toEqual(["unknown"]);
    expect(effect).toMatchObject({
      status: "unknown",
      receipt: {
        progress: {
          kind: "unconfirmed",
          message:
            "3 sites copied. Look at these before you copy them again, nobody knows how far they came: https://lost.example. Already open, site storage left alone: https://open.example. May ask you to sign in again: https://key.example. Not copied: https://github.io.",
        },
      },
    });
  });

  it("keeps only the refusal reason or verified partial result for the person's profile", async () => {
    const type = "browser.sign-in.copy";
    const copy = { from: createId("browserProfile"), to: createId("browserProfile") };
    const { attempts } = recorded();
    const settle = vi.spyOn(attempts, "settle");
    const input = {
      row: commandTable[type] as CommandRow,
      attempts,
      attempt: { ...attempt, type, copy, callerKey: "person", connectionId: null },
    };
    await runCommandEffect({
      ...input,
      act: async () => {
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "conflict",
            reason: "runtime-outdated",
            message: "private diagnostic",
          }),
        );
      },
    });
    expect(settle.mock.calls[0]?.[2]).toMatchObject({
      status: "failed",
      copy: { ...copy, reason: "runtime-outdated" },
    });
    const partial = {
      type,
      copied: 2,
      skipped: [],
      storage: [{ site: "https://check.test", reason: "unknown" }],
    };
    await runCommandEffect({
      ...input,
      act: async () => ({ ...partial, extra: "private diagnostic" }),
    });
    expect(settle.mock.calls[1]?.[2]).toMatchObject({
      status: "unknown",
      copy: { ...copy, partial },
    });
    expect(JSON.stringify(settle.mock.calls)).not.toContain("private diagnostic");
  });

  it("replays a sign-in copy's receipt from before it named what sites keep", async () => {
    const type = "browser.sign-in.copy";
    const result = { type, copied: 2, skipped: [] };
    const act = vi.fn();
    const replayed = await runCommandEffect({
      row: commandTable[type] as CommandRow,
      attempt: { ...attempt, type },
      attempts: {
        begin: async () => ({
          kind: "prior",
          state: "done",
          outcome: { status: "done", result },
        }),
        settle: vi.fn(),
      },
      act,
    });
    expect(replayed).toMatchObject({ status: "done", output: result });
    expect(act).not.toHaveBeenCalled();
  });

  it("captures and replays browser.sign-in.copy receipts (K1) without re-running act or leaking extra fields", async () => {
    const { attempts } = recorded();
    const settle = vi.spyOn(attempts, "settle");
    const type = "browser.sign-in.copy";
    const output = {
      type,
      copied: 2,
      limitedAccess: ["https://site27.test"],
      skipped: [{ site: "https://github.io", reason: "unsupported" as const }],
      storage: [{ site: "https://open.example", reason: "open" as const }],
      leakedCookie: "secret-cookie-value",
    };
    const captured = await runCommandEffect({
      row: commandTable[type] as CommandRow,
      attempt: { ...attempt, type },
      attempts,
      act: async () => output,
    });
    const cleanResult = {
      type,
      copied: 2,
      limitedAccess: ["https://site27.test"],
      skipped: [{ site: "https://github.io", reason: "unsupported" }],
      storage: [{ site: "https://open.example", reason: "open" }],
    };
    const expectedReceipt = { status: "done", result: cleanResult } as const;
    expect(captured).toEqual({ status: "done", output, receipt: expectedReceipt });
    expect(settle).toHaveBeenCalledExactlyOnceWith("cat_1", "done", expectedReceipt);

    const replayAct = vi.fn();
    const replayed = await runCommandEffect({
      row: commandTable[type] as CommandRow,
      attempt: { ...attempt, type },
      attempts: {
        begin: async () => ({ kind: "prior", state: "done", outcome: expectedReceipt }),
        settle: vi.fn(),
      },
      act: replayAct,
    });
    expect(replayed).toEqual({ status: "done", output: cleanResult, receipt: expectedReceipt });
    expect(replayAct).not.toHaveBeenCalled();
  });
});
