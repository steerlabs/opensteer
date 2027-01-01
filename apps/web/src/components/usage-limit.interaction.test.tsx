// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { createId, harnessUsageLimitFailureCode, RunIdSchema } from "@opensteer/core";
import type { HostClient, HostSnapshot, RunEntry, ThreadSummary } from "@opensteer/client/host";
import { client, click, mount, until } from "./workspace/workspace.interaction.test-support.js";

/** An open task a usage limit stopped, with a message held behind it: one app, one story. */

const threadId = "thr_00000000-0000-4000-8000-000000000004";
const runId = RunIdSchema.parse("run_00000000-0000-4000-8000-0000000000aa");
const day = 24 * 60 * 60_000;

async function openLimited(resetAt: string, scheduled = false) {
  const at = new Date(Math.min(Date.now(), Date.parse(resetAt)) - 60_000).toISOString();
  const stopped: RunEntry = {
    kind: "run",
    id: `run:${runId}`,
    runId,
    status: "failed",
    createdAt: at,
    endedAt: at,
    replyMessageId: null,
    error: {
      code: harnessUsageLimitFailureCode,
      message: "You've hit your usage limit. Visit https://chatgpt.com/settings/usage.",
      retryable: false,
    },
  };
  const messageId = createId("message");
  const held = {
    canCancel: true,
    canEdit: true,
    canMove: true,
    canSteer: false,
    lease: null,
    input: {
      assignmentId: null,
      cancelReason: null,
      causalChainId: createId("causalChain"),
      createdAt: at,
      deliveredAt: null,
      messageId,
      policy: "queue",
      replyTarget: null,
      runId: null,
      state: "pending",
      threadId,
      updatedAt: at,
    },
    message: {
      author: { kind: "human", displayName: "Me", principalId: "user:me", userId: "me" },
      preview: "Include the card fees",
      truncated: false,
      createdAt: at,
      id: messageId,
      kind: "input",
      runId: null,
      sequence: "1",
      threadId,
    },
  };
  const limited = (thread: ThreadSummary): ThreadSummary =>
    thread.id !== threadId
      ? thread
      : {
          ...thread,
          status: "failed",
          failureCode: harnessUsageLimitFailureCode,
          latestRunCompletedAt: at,
          inputQueuePaused: true,
          pendingRequests: 0,
          usageLimitResetAt: thread.usageLimitResetAt ?? resetAt,
          ...(scheduled ? { limitRecovery: { runId, resetAt, autoResume: true } } : {}),
        };
  await mount(`/tasks/${threadId}`, {
    hostClient: (source) => {
      let base: HostSnapshot | null = null;
      let snapshot: HostSnapshot | null = null;
      const getSnapshot = () => {
        const current: HostSnapshot = source.getSnapshot();
        if (current !== base || snapshot === null) {
          base = current;
          snapshot = {
            ...current,
            threads: current.threads.map(limited),
            waitingRequests: [],
            ...(current.tasks
              ? {
                  tasks: {
                    ...current.tasks,
                    entries: current.tasks.entries.map((entry) => ({
                      ...entry,
                      thread: limited(entry.thread),
                    })),
                  },
                }
              : {}),
          };
        }
        return snapshot;
      };
      const transcript = source.getThreadTranscript(threadId);
      type View = ReturnType<typeof transcript.getSnapshot>;
      let view: View | null = null;
      let drawn: View | null = null;
      const limitedTranscript = {
        ...transcript,
        getSnapshot: () => {
          const current = transcript.getSnapshot();
          if (current !== view || drawn === null) {
            view = current;
            drawn = {
              ...current,
              entries: [stopped],
              requests: [],
              runQueue: [],
              inputQueue: { threadId, items: [held], paused: true, steerRunId: null },
            } as unknown as View;
          }
          return drawn;
        },
      };
      return new Proxy(source, {
        get(target, name) {
          if (name === "getSnapshot") return getSnapshot;
          if (name === "getThreadTranscript")
            return (id: string) =>
              id === threadId ? limitedTranscript : target.getThreadTranscript(id);
          const value: unknown = Reflect.get(target, name);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as unknown as HostClient;
    },
  });
  await until("the limit never showed", () =>
    expect(document.querySelector(".turn-notice")).not.toBeNull(),
  );
}

const words = (selector: string) =>
  document.querySelector(selector)?.textContent?.replaceAll("\u202f", " ") ?? "";
const row = `.side-task[data-thread-id="${threadId}"]`;
const action = (label: string) =>
  [...document.querySelectorAll<HTMLElement>(".turn-notice__actions > *")].find(
    (item) => item.textContent === label,
  );

it("waits in its own turn, and goes on when it is told to", async () => {
  const resetAt = new Date(Date.now() + 2 * day).toISOString();
  await openLimited(resetAt);
  expect(words(".turn-notice__title")).toMatch(/^ChatGPT usage limit reached · Resets /u);
  // It is said once: not again by the composer.
  expect(document.querySelector('.composer-notice[data-about="usage"]')).toBeNull();
  expect(document.querySelector(".composer-dock .turn-notice")).toBeNull();
  // What is held cannot go on yet, so nothing says to press Resume.
  expect(words(".queued")).toContain("Include the card fees");
  expect(words(".queued")).toContain("Held");
  expect(words(".queued")).not.toContain("Press Resume");
  expect(document.querySelector('[aria-label="Resume"]')).toBeNull();
  // Its row waits too; nothing there broke.
  expect(words(`${row} .side-task__work`)).toBe("Limited");
  expect(document.querySelector(`${row} .task-state`)?.getAttribute("data-state")).toBe("waiting");

  await click(action("Resume at reset")!);
  await until("it was never scheduled", () =>
    expect(words(".turn-notice__title")).toMatch(/ · Resumes .+ with your 1 held message$/u),
  );
  expect(client.getSnapshot().threads.find(({ id }) => id === threadId)?.limitRecovery).toEqual({
    runId,
    resetAt,
    autoResume: true,
  });
  expect(words(`${row} .side-task__work`)).toMatch(/^Resumes /u);
  await click(action("Cancel auto-resume")!);
  await until("it stayed scheduled", () => expect(action("Resume at reset")).toBeDefined());
});

it.each([1_000, 60 * 60_000])(
  "keeps Resume optional when auto-resume is %i ms overdue",
  async (overdue) => {
    await openLimited(new Date(Date.now() - overdue).toISOString(), true);
    const resume = vi.spyOn(client, "resumeThreadInputQueue");
    expect.soft(words(`${row} .side-task__work`)).toBe("Auto-resume pending");
    expect.soft(words(".turn-notice__title")).toContain("Auto-resume pending");
    expect(words(".queued")).toContain("Include the card fees");
    expect.soft(words(".queued")).not.toContain("Press Resume");

    const retry = document.querySelector<HTMLButtonElement>('[aria-label="Resume"]');
    expect(retry).not.toBeNull();
    await until("Resume stayed disabled", () => expect(retry!.disabled).toBe(false));
    expect(resume).not.toHaveBeenCalled();
    await click(retry!);
    expect(resume).toHaveBeenCalledExactlyOnceWith(threadId, undefined);
  },
);

it("offers Resume wherever it is offered once the limit has reset", async () => {
  await openLimited(new Date(Date.now() - 1_000).toISOString());
  expect(words(".turn-notice__title")).toMatch(/ · Limit reset /u);
  expect(action("Resume now")).toBeDefined();
  expect(words(".queued")).toContain(
    "Held. Press Resume to go on. What waits here goes first, before a new message.",
  );
  expect(document.querySelector('[aria-label="Resume"]')).not.toBeNull();
  expect(words(`${row} .side-task__work`)).toBe("Ready to resume");

  const { dispatch } = client;
  let resumed = false;
  client.dispatch = async (command) => {
    resumed ||= command.type === "thread.limitRecovery.set" && command.autoResume;
    return dispatch.call(client, command);
  };
  await act(async () => action("Resume now")!.click());
  expect(resumed).toBe(true);
  expect(
    client.getSnapshot().threads.find(({ id }) => id === threadId)?.limitRecovery ?? null,
  ).toBeNull();
});
