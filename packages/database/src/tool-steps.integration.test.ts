import type { PendingAgentEvent } from "@opensteer/protocol";
import { expect } from "vitest";
import { readTranscriptItem, readTranscriptPage } from "./personal-sync-store.js";
import { describeStore, pendingEvent } from "./store.integration.test-support.js";

describeStore("tool steps", (it) => {
  it("records what a call was when it starts and what it came to when it ends", async ({
    storeFixture,
  }) => {
    const { store, database, startRunFixture } = storeFixture;
    const f = await startRunFixture("tool-steps");
    let ordinal = 0;
    const commit = (event: Pick<PendingAgentEvent, "data" | "type">) =>
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
        event: pendingEvent({
          ...event,
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          ordinal: ++ordinal,
          runId: f.run.id,
          threadId: f.thread.id,
        } as PendingAgentEvent),
      });
    const site = "https://brex.com";
    const calls = [
      {
        callId: "read",
        tool: { namespace: "codex", name: "shell" },
        arguments: {
          command: "/bin/zsh -lc 'cat docs/architecture.md'",
          commandActions: [
            {
              command: "cat docs/architecture.md",
              name: "architecture.md",
              path: "docs/architecture.md",
              type: "read",
            },
          ],
        },
        completed: { isError: false, output: { text: "# Architecture" } },
      },
      {
        callId: "sign-in",
        tool: { namespace: "opensteer", name: "saved_login_request" },
        arguments: { site },
        completed: {
          isError: false,
          output: {
            text: JSON.stringify({
              status: "ready",
              site,
              account: "ops@brex.com",
              loginRef: "lgr_never-on-a-card",
            }),
          },
        },
      },
      {
        callId: "declined",
        tool: { namespace: "codex", name: "shell" },
        arguments: { command: "rm -rf build" },
        completed: { isError: true, outcome: "declined", output: { text: "Declined" } },
      },
      {
        callId: "cut",
        tool: { namespace: "codex", name: "shell" },
        arguments: { command: "pnpm deploy" },
        completed: { isError: true, outcome: "cancelled", output: { text: "deploying…" } },
      },
    ] as const;
    for (const call of calls)
      await commit({
        type: "tool.started",
        data: { callId: call.callId, tool: call.tool, arguments: call.arguments },
      });

    const started = await database
      .selectFrom("toolCalls")
      .select(["callId", "status", "step"])
      .where("runId", "=", f.run.id)
      .execute();
    expect(Object.fromEntries(started.map((row) => [row.callId, row.step]))).toEqual({
      read: {
        kind: "read",
        effect: "read",
        action: "command",
        paths: ["docs/architecture.md"],
        target: "cat docs/architecture.md",
        subject: "architecture.md",
      },
      "sign-in": {
        kind: "home",
        effect: "write",
        name: "saved_login_request",
        subject: site,
      },
      declined: { kind: "command", effect: "write", target: "rm -rf build" },
      cut: { kind: "command", effect: "write", target: "pnpm deploy" },
    });

    for (const call of calls)
      await commit({ type: "tool.completed", data: { callId: call.callId, ...call.completed } });
    // A result whose start never arrived, which the engine gave up on: still unknown.
    await commit({
      type: "tool.completed",
      data: {
        callId: "unstarted",
        isError: false,
        outcome: "cancelled",
        output: { text: "" },
      },
    });

    const ended = await database
      .selectFrom("toolCalls")
      .select(["id", "callId", "status", "isError", "step", "output"])
      .where("runId", "=", f.run.id)
      .execute();
    const row = (callId: string) => ended.find((candidate) => candidate.callId === callId)!;
    expect(row("sign-in").step?.result).toEqual({
      access: {
        credential: "login",
        result: { status: "ready", site, account: "ops@brex.com" },
      },
    });
    expect(row("declined")).toMatchObject({
      status: "completed",
      isError: true,
      step: { result: { declined: true } },
    });
    // The engine gave up on it: whatever it did is unknown, and its output is kept.
    expect(row("cut")).toMatchObject({
      status: "interrupted",
      isError: null,
      output: { text: "deploying…" },
    });

    const scope = { kind: "thread", threadId: f.thread.id } as const;
    const page = await readTranscriptPage(database, { viewerId: f.userId, scope });
    if (page.kind !== "page") throw new Error("Expected a transcript page");
    // A card names the Home's record of the call, never the engine's id for it.
    const cards = Object.fromEntries(
      page.items.flatMap((item) =>
        item.kind === "tool"
          ? [[ended.find((candidate) => candidate.id === item.toolCallId)?.callId, item]]
          : [],
      ),
    );
    expect(cards.read).toMatchObject({
      view: { status: "done" },
      step: { kind: "read", subject: "architecture.md" },
    });
    expect(cards["sign-in"]).toMatchObject({
      view: { status: "done" },
      step: { result: { access: { credential: "login" } } },
    });
    expect(JSON.stringify(cards["sign-in"])).not.toContain("lgr_never-on-a-card");
    expect(cards.declined).toMatchObject({ view: { status: "declined" } });
    expect(cards.cut).toMatchObject({ view: { status: "stopped" } });
    expect(row("unstarted")).toMatchObject({
      status: "interrupted",
      isError: null,
      step: { kind: "other", effect: "write" },
    });
    expect(cards.unstarted).toMatchObject({ view: { status: "stopped" } });
    await expect(
      readTranscriptItem(database, { viewerId: f.userId, scope, itemId: cards.cut!.id }),
    ).resolves.toMatchObject({ body: { kind: "tool", output: { text: "deploying…" } } });
  });
});
