import {
  createId,
  HarnessInstanceIdSchema,
  ModelSelectionSchema,
  ProviderSessionIdSchema,
} from "@opensteer/core";
import type { HostApiCommand, HostApiCommandOutput } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { HostClientRequestError } from "./client.js";
import { sendToOlderHome, type OlderHome } from "./older-home.js";

/*
 * An app that updated before its Home. What can go wrong: a first message is lost because the
 * Home knows no command that starts a task with one; an AI picked for a message is dropped; a
 * retry opens a second task; the Home refuses a move it wants the person's word for.
 */
const threadId = createId("thread");
const environmentId = createId("environment");
const codex = HarnessInstanceIdSchema.parse(createId("harnessInstance"));
const claude = HarnessInstanceIdSchema.parse(createId("harnessInstance"));
const session = ProviderSessionIdSchema.parse(createId("providerSession"));
const model = (modelId: string) =>
  ModelSelectionSchema.parse({ modelId, options: {}, providerId: "vendor" });
const content = [{ type: "text" as const, text: "Tidy up\nthe garage" }];

function olderHome(refuse: (command: HostApiCommand) => string | null = () => null) {
  const sent: HostApiCommand[] = [];
  const home: OlderHome = {
    async send(command) {
      sent.push(command);
      const code = refuse(command);
      if (code)
        throw new HostClientRequestError({ code, message: code, retryable: false, status: 409 });
      return {
        type: command.type,
        asOfSequence: "7",
        input: { id: "input" },
        message: { id: "message" },
        run: null,
        thread: { id: threadId },
        wasDuplicate: false,
      } as unknown as never;
    },
    thread: async () => ({
      accessMode: "full-access",
      harnessInstanceId: codex,
      modelSelection: model("first"),
      providerSessionId: session,
    }),
  };
  return { home, sent };
}
const send = (home: OlderHome, command: object): Promise<HostApiCommandOutput> =>
  sendToOlderHome(home, command as HostApiCommand);

describe("a Home from before message-execution-v1", () => {
  it("opens a task, then sends it its first message, in one answer", async () => {
    const { home, sent } = olderHome();
    const answer = await send(home, {
      type: "thread.start",
      idempotencyKey: "start-1",
      content,
      environmentId,
      execution: { accessMode: "auto", harnessInstanceId: claude, modelSelection: model("m") },
    });
    expect(sent).toEqual([
      {
        type: "thread.create",
        accessMode: "auto",
        environmentId,
        generateTitle: true,
        harnessInstanceId: claude,
        idempotencyKey: "start-1:open",
        modelSelection: model("m"),
        title: "Tidy up",
      },
      {
        type: "thread.sendMessage",
        content,
        delivery: "queue",
        idempotencyKey: "start-1",
        threadId,
      },
      {
        type: "execution.preferences.remember",
        accessMode: "auto",
        idempotencyKey: "start-1:remember",
        selection: { environmentId, harnessInstanceId: claude, modelSelection: model("m") },
      },
    ]);
    expect(answer).toMatchObject({ type: "thread.start", thread: { id: threadId } });
  });

  it("makes the AI picked for a message the task's before sending it", async () => {
    const { home, sent } = olderHome();
    await send(home, {
      type: "thread.sendMessage",
      idempotencyKey: "say-1",
      content,
      delivery: "auto",
      execution: { harnessInstanceId: codex, modelSelection: model("second") },
      threadId,
    });
    expect(sent.map(({ type }) => type)).toEqual(["thread.execution.update", "thread.sendMessage"]);
    expect(sent[0]).not.toHaveProperty("continuation");
    expect(sent[1]).toEqual({
      type: "thread.sendMessage",
      idempotencyKey: "say-1",
      content,
      delivery: "queue",
      threadId,
    });
  });

  it("sends nothing but the message when the pick is what the task runs on", async () => {
    const { home, sent } = olderHome();
    await send(home, {
      type: "thread.sendMessage",
      idempotencyKey: "say-2",
      content,
      delivery: "steer",
      execution: {
        accessMode: "full-access",
        harnessInstanceId: codex,
        modelSelection: model("first"),
      },
      threadId,
    });
    expect(sent).toMatchObject([{ type: "thread.sendMessage", delivery: "steer" }]);
  });

  it("leaves the session of the account it moves from, which the Home asks for", async () => {
    const { home, sent } = olderHome((command) =>
      command.type === "thread.execution.update" && !command.continuation ? "conflict" : null,
    );
    await send(home, {
      type: "thread.sendMessage",
      idempotencyKey: "say-3",
      content,
      delivery: "auto",
      execution: { accessMode: "auto", harnessInstanceId: claude, modelSelection: model("m") },
      threadId,
    });
    expect(sent.map(({ type }) => type)).toEqual([
      "thread.access.update",
      "thread.execution.update",
      "thread.execution.update",
      "thread.sendMessage",
    ]);
    expect(sent[2]).toMatchObject({ continuation: { expectedProviderSessionId: session } });
    // Sent again, each step says the same key, so the Home repeats none of them.
    expect(sent.map((command) => "idempotencyKey" in command && command.idempotencyKey)).toEqual([
      "say-3:mode",
      "say-3:choose",
      "say-3:leave",
      "say-3",
    ]);
  });

  it("says what stopped a change of model, and does not send the message without it", async () => {
    const { home, sent } = olderHome(({ type }) =>
      type === "thread.execution.update" ? "conflict" : null,
    );
    await expect(
      send(home, {
        type: "thread.sendMessage",
        idempotencyKey: "say-4",
        content,
        delivery: "auto",
        execution: { harnessInstanceId: codex, modelSelection: model("gone") },
        threadId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(sent.map(({ type }) => type)).toEqual(["thread.execution.update"]);
  });
});
