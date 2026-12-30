import { supportEmail } from "@opensteer/control-plane-protocol";
import { MockHostClient } from "@opensteer/client/mock";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import {
  createId,
  harnessUsageLimitFailureCode,
  runTerminationUnprovenCode,
} from "@opensteer/core";
import type {
  MessageEntry,
  RunEntry,
  ToolEntry,
  UsageLimitRecoveryModel,
} from "@opensteer/client/host";
import { ActiveUsageLimitContext, type ActiveUsageLimit } from "@opensteer/client/react";
import { AgentTranscript } from "./agent-activity.js";
import { withToolStep } from "@opensteer/client/mock";

const limitModel: UsageLimitRecoveryModel = {
  runId: "run-a",
  driverKind: "codex",
  chatGptKind: "personal",
  title: "ChatGPT usage limit reached",
  timing: "Resets Dec 21, 5:28 PM",
  detail: null,
  resetAt: "2026-12-21T22:28:00.000Z",
  resetPassed: false,
  canSchedule: true,
  scheduled: false,
  resuming: false,
  resumeActionLabel: "Resume at reset",
  holdsMessages: true,
};

function tool(overrides: Partial<Omit<ToolEntry, "step">> = {}): ToolEntry {
  return withToolStep({
    arguments: { command: "pnpm test" },
    callId: "call-1",
    completedAt: "2026-08-16T10:00:04.000Z",
    createdAt: "2026-08-16T10:00:01.000Z",
    id: "tool:run-a:call-1",
    integration: null,
    isError: false,
    kind: "tool",
    output: { text: "12 tests passed" },
    runId: "run-a",
    state: "done",
    streamText: "",
    tool: { name: "shell", namespace: "codex" },
    ...overrides,
  });
}

describe("AgentTranscript", () => {
  it("keeps the last activity but removes shimmer and typing when disconnected", () => {
    const entries = [tool({ state: "running", completedAt: null })];
    const live = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript entries={entries} />
      </MemoryRouter>,
    );
    expect(live).toContain("trace-line__label--live");
    expect(live).not.toContain("work--live");
    const stale = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript activity="working" entries={entries} live={false} />
      </MemoryRouter>,
    );
    expect(stale).toContain("work__label");
    expect(stale).not.toContain("work--live");
    expect(stale).not.toContain("trace-line__label--live");
    expect(stale).not.toContain("stream-caret");
    expect(
      renderToStaticMarkup(<AgentTranscript activity="working" entries={[]} live={false} />),
    ).not.toContain("work--live");
  });

  it("positions only the viewing human as the user and labels every other author", () => {
    const viewerUserId = createId("user");
    const otherUserId = createId("user");
    const threadId = createId("thread");
    const runId = createId("run");
    const entries: MessageEntry[] = [
      {
        author: {
          displayName: "Alex",
          kind: "human",
          principalId: `user:${viewerUserId}`,
          userId: viewerUserId,
        },
        body: "My request",
        createdAt: "2026-08-16T10:00:00.000Z",
        id: "message-human-self",
        kind: "message",
        messageKind: "input",
        runId: null,
      },
      {
        author: {
          displayName: "Alex",
          kind: "human",
          principalId: `user:${otherUserId}`,
          userId: otherUserId,
        },
        body: "A collaborator update",
        createdAt: "2026-08-16T10:00:01.000Z",
        id: "message-human-other",
        kind: "message",
        messageKind: "input",
        runId: null,
      },
      {
        author: {
          displayName: "Flight research",
          kind: "agent",
          runId,
          threadId,
        },
        body: "I found three options",
        createdAt: "2026-08-16T10:00:02.000Z",
        id: "message-agent",
        kind: "message",
        messageKind: "assistant",
        runId,
      },
      {
        author: {
          kind: "connection",
          connectionId: "mcn_external",
          displayName: "Connected research agent",
        },
        body: "External agent input",
        createdAt: "2026-08-16T10:00:03.000Z",
        id: "message-connection",
        kind: "message",
        messageKind: "input",
        runId: null,
      },
    ];

    const markup = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript entries={entries} viewerUserId={viewerUserId} />
      </MemoryRouter>,
    );

    expect(markup.match(/class="msg--user"/g)).toHaveLength(1);
    expect(markup).toContain("msg--assistant");
    expect(markup).toContain("Alex");
    expect(markup).toContain("Flight research");
    expect(markup).toContain("Connected research agent");
  });

  it("gives connection-authored input no row in a conversation, like other agent input", () => {
    const entry: MessageEntry = {
      author: { kind: "connection", connectionId: "mcn_external", displayName: "Research agent" },
      body: "External agent input",
      createdAt: "2026-11-03T10:00:00.000Z",
      id: "message-connection",
      kind: "message",
      messageKind: "input",
      runId: null,
    };
    const markup = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript conversation entries={[entry]} viewerUserId="owner" />
      </MemoryRouter>,
    );
    // A conversation draws what its agent says and what needs the reader; an
    // external agent's input is for that agent, and is never drawn as the person.
    expect(markup).not.toContain("External agent input");
    expect(markup).not.toContain('class="msg--user"');
  });

  it("renders a collaborator's message as their own labeled words, not agent output", () => {
    const viewerUserId = createId("user");
    const entries: MessageEntry[] = [
      {
        author: {
          displayName: "Alex",
          kind: "human",
          principalId: `user:${createId("user")}`,
          userId: createId("user"),
        },
        body: "A collaborator update",
        createdAt: "2026-08-16T10:00:01.000Z",
        id: "message-human-other",
        kind: "message",
        messageKind: "input",
        runId: null,
      },
    ];

    const markup = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript entries={entries} viewerUserId={viewerUserId} />
      </MemoryRouter>,
    );

    expect(markup).toContain("msg--input");
    // A person's words read with the person profile, never as an agent's Markdown.
    expect(markup).toContain("md-prose--person");
    expect(markup).toContain('<span class="input-card__name">Alex</span>');
    // Another person is not a place to go: their name is not a link.
    expect(markup).not.toContain('<a class="input-card__sender"');
    expect(markup).not.toContain("msg--assistant");
  });

  // Failure mode: a step the agent read and carried on from reads as the
  // turn failing, or as an alarm on a turn that answered.
  it("keeps a step that returned an error behind the status line, without calling the turn a failure", () => {
    const markup = renderToStaticMarkup(
      <AgentTranscript
        entries={[
          run(),
          tool({ isError: true, output: { text: "exit 1" }, state: "failed" }),
          reply(),
        ]}
      />,
    );
    expect(markup).toContain("Worked for");
    expect(markup).not.toContain("error");
    expect(markup).not.toContain("turn-notice--failed");
  });

  it("never puts what a Run consumed under its turn, whatever the engine stated", () => {
    const usage = {
      cachedInputTokens: 12_760,
      costUsd: 0.0873,
      inputTokens: 18_430,
      outputTokens: 1_265,
    };
    for (const status of ["running", "completed", "failed", "interrupted"] as const) {
      const markup = renderToStaticMarkup(
        <AgentTranscript entries={[run({ status, usage }), tool(), reply()]} />,
      );
      expect(markup).not.toMatch(/\d+(\.\d+)?k (in|out)|cached|\$0\.09|Execution details/);
    }
  });

  it("puts a failed Run's outcome after its reply", () => {
    const markup = renderToStaticMarkup(
      <AgentTranscript
        entries={[
          run({
            error: { code: "runner_lost", message: "The Runner disconnected.", retryable: true },
            status: "failed",
          }),
          tool({ completedAt: "2026-08-16T10:00:04.000Z", state: "stopped" }),
          reply(),
        ]}
      />,
    );
    expect(markup.indexOf("All tests pass.")).toBeLessThan(markup.indexOf("turn-notice--failed"));
    expect(markup).toContain("The Runner disconnected.");
  });

  it("keeps a usage limit the Thread has gone on from as a quiet line with nothing to press", () => {
    const limited = run({
      error: { code: harnessUsageLimitFailureCode, message: "Limit reached.", retryable: true },
      status: "failed",
    });
    const limit: ActiveUsageLimit = {
      canRespond: true,
      model: { ...limitModel, runId: "run-b" },
      signIn: () => undefined,
      switchAccount: null,
    };
    for (const value of [null, limit]) {
      const markup = renderToStaticMarkup(
        <MemoryRouter>
          <ActiveUsageLimitContext value={value}>
            <AgentTranscript entries={[limited]} />
          </ActiveUsageLimitContext>
        </MemoryRouter>,
      );
      expect(markup).toContain("Usage limit reached");
      expect(markup).not.toContain("turn-notice--failed");
      expect(markup).not.toContain("turn-notice__actions");
      expect(markup).not.toContain("sending again may work");
    }
  });

  it("links only the latest full-disk failure on the current Cloud Computer to settings", () => {
    const endedAt = "2026-08-16T10:01:00.000Z";
    const message = `The computer's disk was full when this ran. If your agent can still answer, ask it what takes up the space. Otherwise write to us: ${supportEmail}. We answer as soon as we can.`;
    const code = "cloud_computer_disk_full";
    const client = new MockHostClient({ latencyMs: 0 });
    const base = client.getSnapshot();
    const thread = base.threads[0]!;
    const snapshot = (
      homeKind: "mac" | "cloud-computer",
      latestRunCompletedAt: string | null = endedAt,
    ) => ({
      ...base,
      identityConfig: { ...base.identityConfig!, homeKind },
      threads: [
        { ...thread, latestRunCompletedAt, latestRunStatus: "failed" as const, failureCode: code },
      ],
    });
    const state = vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot("cloud-computer"));
    const show = (reason: string, text: string) =>
      renderToStaticMarkup(
        <MemoryRouter>
          <AgentTranscript
            attachmentReader={client}
            threadId={thread.id}
            entries={[
              run({
                status: "failed",
                endedAt,
                error: { code: reason, message: text, ownerMessage: text, retryable: false },
              }),
            ]}
          />
        </MemoryRouter>,
      );
    const local = show(
      "runner_execution_error",
      "This computer's disk is full. Free some space on it.",
    );
    expect(local).toContain("Free some space on it.");
    expect(local).not.toContain("mailto:");
    expect(show(code, "Write to somebody@example.test.")).not.toContain("mailto:");
    const full = show(code, message);
    expect(full).toContain(`href="mailto:${supportEmail}"`);
    expect(full).toContain('href="/settings/account/cloud-computer"');
    expect(full).toContain("disk was full");
    expect(full).not.toMatch(/disk is full|try again|sending again/iu);
    for (const current of [
      snapshot("mac"),
      snapshot("cloud-computer", "2026-08-16T10:04:00.000Z"),
      snapshot("cloud-computer", null),
    ]) {
      state.mockReturnValue(current);
      const history = show(code, message);
      expect(history).toContain("disk was full");
      expect(history).toContain(`href="mailto:${supportEmail}"`);
      expect(history).not.toContain('href="/settings/account/cloud-computer"');
    }
    client.dispose();
  });

  it("says stopping could not be confirmed instead of Run failed when termination is unproven", () => {
    const unproven = run({
      error: {
        code: runTerminationUnprovenCode,
        message: "The Runner could not verify that all Run processes stopped.",
        retryable: false,
      },
      status: "failed",
    });
    for (const conversation of [false, true]) {
      const markup = renderToStaticMarkup(
        <MemoryRouter>
          <AgentTranscript conversation={conversation} entries={[unproven]} />
        </MemoryRouter>,
      );
      expect(markup).not.toContain("Run failed");
      expect(markup).not.toContain("Opensteer couldn’t finish");
      expect(markup).not.toContain("turn-notice--failed");
      expect(markup).not.toContain('role="alert"');
      expect(markup).toContain('role="status"');
      expect(markup).toContain("Couldn’t confirm this stopped");
      expect(markup).toContain("may still be running on that device");
      expect(markup).not.toContain("Force unlock");
      expect(markup).not.toContain("Ignore");
    }
    const retired = run({
      interruptedCause: "engine-retired",
      status: "interrupted",
    });
    const retiredMarkup = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript entries={[retired]} />
      </MemoryRouter>,
    );
    expect(retiredMarkup).toContain("Run cut short");
    expect(retiredMarkup).not.toContain("turn-notice--failed");
    expect(retiredMarkup).not.toContain('role="alert"');
    expect(retiredMarkup).toContain('role="status"');
    const confirmed = run({
      status: "interrupted",
      stopConfirmedAt: "2026-08-16T10:05:00.000Z",
    });
    const confirmedMarkup = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript entries={[confirmed]} />
      </MemoryRouter>,
    );
    expect(confirmedMarkup).toContain("Run stopped.");
    expect(confirmedMarkup).toContain("Confirmed stopped at");
  });

  it("explains in plain words when a shared engine retired under another task's stop", () => {
    const retired = run({
      interruptedCause: "engine-retired",
      status: "interrupted",
    });
    for (const conversation of [false, true]) {
      const markup = renderToStaticMarkup(
        <MemoryRouter>
          <AgentTranscript conversation={conversation} entries={[retired]} />
        </MemoryRouter>,
      );
      expect(markup).not.toContain("Run stopped.");
      expect(markup).toContain("Run cut short");
      expect(markup).toContain(
        "end its shared engine to make sure another task had stopped; it will start again when work next needs it",
      );
      expect(markup).toContain("send a message to continue");
    }
  });

  it("says nothing stopped when a Run ended to wait on the person's answer", () => {
    for (const conversation of [false, true]) {
      const markup = renderToStaticMarkup(
        <MemoryRouter>
          <AgentTranscript
            conversation={conversation}
            entries={[run({ interruptedCause: "request-hold", status: "interrupted" })]}
          />
        </MemoryRouter>,
      );
      expect(markup).not.toContain("Run stopped.");
      expect(markup).not.toContain("Stopped.");
    }
    // A Run the person stopped still says so.
    const stopped = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript entries={[run({ status: "interrupted" })]} />
      </MemoryRouter>,
    );
    expect(stopped).toContain("Run stopped.");
  });
});

function run(overrides: Partial<RunEntry> = {}): RunEntry {
  return {
    createdAt: "2026-08-16T10:00:00.000Z",
    error: null,
    id: "run:run-a",
    kind: "run",
    replyMessageId: null,
    runId: "run-a",
    status: "completed",
    ...overrides,
  };
}

function reply(overrides: Partial<MessageEntry> = {}): MessageEntry {
  return {
    author: { cause: "test", kind: "platform" },
    body: "All tests pass.",
    createdAt: "2026-08-16T10:00:05.000Z",
    id: "message-reply",
    kind: "message",
    messageKind: "assistant",
    runId: "run-a",
    ...overrides,
  };
}

it("renders a direct message with the normal assistant renderer", () => {
  const direct: MessageEntry = {
    id: "notice",
    kind: "message",
    messageKind: "assistant",
    runId: "run-a",
    createdAt: "2026-08-16T10:00:00.000Z",
    author: { kind: "platform", cause: "test" },
    body: "Milestone passed.",
    direct: true,
  };
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <AgentTranscript entries={[direct]} />
    </MemoryRouter>,
  );
  expect(html).toContain("Milestone passed.");
  expect(html).toContain('data-message-id="notice"');
});

it("renders a live provider retry notice in both conversation and activity views", () => {
  const retryingRun = run({
    status: "running",
    retry: {
      status: "retrying",
      attempt: 2,
      maxAttempts: 5,
      retryDelayMs: 308_000,
      message: "Selected model is at capacity.",
    },
  });
  for (const conversation of [true, false]) {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <AgentTranscript conversation={conversation} entries={[retryingRun]} />
      </MemoryRouter>,
    );
    expect(html).toContain("Retrying (2/5)");
    expect(html).toContain("Selected model is at capacity.");
    expect(html).toContain("5m 8s retry delay");
  }
  const clearedHtml = renderToStaticMarkup(
    <MemoryRouter>
      <AgentTranscript conversation entries={[run({ status: "running" })]} />
    </MemoryRouter>,
  );
  expect(clearedHtml).not.toContain("Retrying");
});
