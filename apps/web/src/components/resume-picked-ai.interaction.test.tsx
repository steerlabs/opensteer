// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import {
  harnessUsageLimitFailureCode,
  ModelSelectionSchema,
  RunIdSchema,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  accessModeLabel,
  pickedOtherReadyAi,
  resumeTaskExecution,
  type ExecutionSelection,
  type HostClient,
  type HostSnapshot,
  type RunEntry,
  type ThreadPlacementOption,
  type ThreadSummary,
} from "@opensteer/client/host";
import { client, click, mount, until } from "./workspace/workspace.interaction.test-support.js";

const threadId = "thr_00000000-0000-4000-8000-000000000004";
const runId = RunIdSchema.parse("run_00000000-0000-4000-8000-0000000000aa");
const day = 24 * 60 * 60_000;

type ActionCall =
  | { readonly kind: "updateAccess"; readonly accessMode: ThreadAccessMode }
  | {
      readonly kind: "updateExecution";
      readonly harnessInstanceId: string;
      readonly modelId: string;
    }
  | { readonly kind: "resume"; readonly runId: string | undefined };

async function openLimitedWithoutHeld(resetAt: string | null) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const calls: ActionCall[] = [];
  await mount(`/tasks/${threadId}`, {
    hostClient: (source) => {
      const initialThread = source.getSnapshot().threads.find(({ id }) => id === threadId)!;
      const stopped: RunEntry = {
        kind: "run",
        id: `run:${runId}`,
        runId,
        harnessInstanceId: initialThread.harnessInstanceId,
        status: "failed",
        createdAt: at,
        endedAt: at,
        replyMessageId: null,
        error: {
          code: harnessUsageLimitFailureCode,
          message: "You've hit your usage limit.",
          retryable: false,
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
              inputQueuePaused: false,
              pendingRequests: 0,
              usageLimitResetAt: resetAt,
            };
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
              inputQueue: { threadId, items: [], paused: false, steerRunId: null },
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
          if (name === "updateThreadAccess")
            return (id: string, accessMode: ThreadAccessMode) => {
              calls.push({ kind: "updateAccess", accessMode });
              return target.updateThreadAccess(id, accessMode);
            };
          if (name === "updateThreadExecution")
            return (
              id: string,
              selection: Pick<ExecutionSelection, "harnessInstanceId" | "modelSelection">,
            ) => {
              calls.push({
                kind: "updateExecution",
                harnessInstanceId: selection.harnessInstanceId,
                modelId: selection.modelSelection.modelId,
              });
              return target.updateThreadExecution(id, selection);
            };
          if (name === "resumeThreadInputQueue")
            return async (_id: string, resumedRunId?: string) => {
              calls.push({ kind: "resume", runId: resumedRunId });
            };
          const value: unknown = Reflect.get(target, name);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as unknown as HostClient;
    },
  });
  await until("the limit notice never showed", () =>
    expect(document.querySelector(".turn-notice")).not.toBeNull(),
  );
  const thread = client.getSnapshot().threads.find(({ id }) => id === threadId)!;
  const claude = client
    .getSnapshot()
    .harnesses.find((h) => h.driverKind === "claude" && h.environmentId === thread.environmentId)!;
  return { calls, claudeId: claude.id };
}

async function pickClaudeSonnet() {
  await click(document.querySelector(".exec-controls .exec-pill")!);
  await click(document.querySelector('.execution-menu__engine[aria-label="Claude Code"]')!);
  await click(
    document.querySelector('button[role="menuitemradio"][aria-label="Claude Sonnet 5"]')!,
  );
  await until("composer pill did not update to Claude Code", () =>
    expect(
      document.querySelector(".exec-controls .exec-pill")?.getAttribute("aria-label"),
    ).toContain("Claude Code"),
  );
}

it("applies the composer's picked AI before resuming a usage-limited task", async () => {
  const { calls, claudeId } = await openLimitedWithoutHeld(null);
  expect(document.querySelector('button[aria-label="Resume"]')).not.toBeNull();

  await pickClaudeSonnet();
  expect(calls).toEqual([]);

  await click(document.querySelector('button[aria-label="Resume"]')!);
  await until("Resume never acted", () => expect(calls.length).toBeGreaterThan(0));
  expect(calls[0]).toEqual({
    kind: "updateExecution",
    harnessInstanceId: claudeId,
    modelId: "claude-sonnet-5",
  });
});

it("resumes on the picked AI in the access mode picked with it", async () => {
  const { calls, claudeId } = await openLimitedWithoutHeld(null);
  expect(client.getSnapshot().threads.find(({ id }) => id === threadId)?.accessMode).toBe(
    "full-access",
  );
  await pickClaudeSonnet();
  const pill = () => document.querySelector(".exec-controls .exec-pill")!;
  const asks = accessModeLabel("approval-required");
  // The menu stays open after a model is picked where that one has settings of its own.
  if (!document.querySelector(".execution-menu")) await click(pill());
  await click(document.querySelector(".execution-menu__bottom")!);
  const modes = document.querySelectorAll('[role="group"][aria-label="Access mode"] button');
  await click([...modes].find((node) => node.textContent?.includes(asks))!);
  await until("the picked mode never showed", () => expect(pill().textContent).toContain(asks));
  expect(calls).toEqual([]);

  await click(document.querySelector('button[aria-label="Resume"]')!);
  await until("Resume never acted", () => expect(calls.length).toBeGreaterThan(1));
  // The mode is the task's before the switch can start any work.
  expect(calls.slice(0, 2)).toEqual([
    { kind: "updateAccess", accessMode: "approval-required" },
    { kind: "updateExecution", harnessInstanceId: claudeId, modelId: "claude-sonnet-5" },
  ]);
});

it("offers Resume once the person picks another ready AI during a future reset window", async () => {
  const { calls, claudeId } = await openLimitedWithoutHeld(
    new Date(Date.now() + 2 * day).toISOString(),
  );
  expect(document.querySelector('button[aria-label="Resume"]')).toBeNull();

  await pickClaudeSonnet();
  await until("Resume was never offered for the picked AI", () =>
    expect(document.querySelector('button[aria-label="Resume"]')).not.toBeNull(),
  );

  await click(document.querySelector('button[aria-label="Resume"]')!);
  await until("Resume never acted", () => expect(calls.length).toBeGreaterThan(0));
  expect(calls[0]).toEqual({
    kind: "updateExecution",
    harnessInstanceId: claudeId,
    modelId: "claude-sonnet-5",
  });
});

it("skips a second resume when switching already starts the task, and ignores signed-out picks", async () => {
  const model = ModelSelectionSchema.parse({
    modelId: "claude-sonnet-5",
    options: {},
    providerId: "anthropic",
  });
  const selection: ExecutionSelection = {
    environmentId: "main",
    harnessInstanceId: "claude",
    modelSelection: model,
  };
  const ready = {
    accessModes: null,
    available: true,
    environmentId: "main",
    harnessInstanceId: "claude",
    observedConnections: [],
  } as unknown as ThreadPlacementOption;
  const pick = {
    execution: { harnessInstanceId: "claude", modelSelection: model },
    keptAccessMode: "full-access" as const,
    selection,
  };

  expect(pickedOtherReadyAi({ harnessInstanceId: "codex" }, pick, [ready])).toBe(true);
  expect(
    pickedOtherReadyAi({ harnessInstanceId: "codex" }, { execution: undefined, selection }, [
      ready,
    ]),
  ).toBe(false);
  expect(
    pickedOtherReadyAi({ harnessInstanceId: "codex" }, pick, [
      { ...ready, reportedSignedOut: true },
    ]),
  ).toBe(false);

  const calls: string[] = [];
  const host = {
    resumeThreadInputQueue: vi.fn(async () => {
      calls.push("resume");
    }),
    updateThreadAccess: vi.fn(async () => {
      calls.push("access");
      return { status: "failed" } as ThreadSummary;
    }),
    updateThreadExecution: vi.fn(async () => {
      calls.push("execution");
      return { status: "running" } as ThreadSummary;
    }),
  };
  const strict = {
    accessModes: ["approval-required"],
    available: true,
    environmentId: "main",
    harnessInstanceId: "claude",
    observedConnections: [],
  } as unknown as ThreadPlacementOption;
  await resumeTaskExecution(host, { accessMode: "full-access", id: threadId }, { runId }, pick, [
    strict,
  ]);
  // Narrows access when switching to a stricter engine, and skips a duplicate resume once running.
  expect(calls).toEqual(["access", "execution"]);
  expect(host.resumeThreadInputQueue).not.toHaveBeenCalled();

  calls.length = 0;
  host.updateThreadExecution.mockImplementationOnce(async () => {
    calls.push("execution");
    return { status: "failed" } as ThreadSummary;
  });
  await resumeTaskExecution(
    host,
    { accessMode: "approval-required", id: threadId },
    { runId },
    pick,
    [ready],
  );
  expect(calls).toEqual(["execution", "resume"]);
  expect(host.resumeThreadInputQueue).toHaveBeenCalledWith(threadId, runId);

  // A mode the pick shows without having picked it counts only where it is stricter.
  for (const [own, kept, set] of [
    ["full-access", "approval-required", ["approval-required"]],
    ["approval-required", "full-access", []],
  ] as const) {
    host.updateThreadAccess.mockClear();
    await resumeTaskExecution(
      host,
      { accessMode: own, id: threadId },
      { runId },
      { ...pick, keptAccessMode: kept },
      [ready],
    );
    expect(host.updateThreadAccess.mock.calls).toEqual(set.map((mode) => [threadId, mode]));
  }
});
