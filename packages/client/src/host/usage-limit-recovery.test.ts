import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  harnessUsageLimitFailureCode,
  idleTaskWork,
  includedAiModel,
  includedAiProvider,
  ModelSelectionSchema,
  ProviderContinuationIdentitySchema,
  RunIdSchema,
  ThreadAccessModeSchema,
} from "@opensteer/core";
import { HarnessModelDescriptorSchema } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import type { RunEntry, ThreadSummary } from "./client.js";
import type { ThreadPlacementOption } from "./thread-placement.js";
import {
  usageLimitActions,
  usageLimitRecoveryModel,
  taskUsageLimitLabel,
  type UsageLimitRecoveryModel,
} from "./usage-limit-recovery.js";

const codexContinuation = ProviderContinuationIdentitySchema.parse({
  continuationKey: `runner:v1:${"a".repeat(43)}`,
  driverKind: "codex",
});
const solDescriptor = HarnessModelDescriptorSchema.parse({
  displayName: "GPT-5.6-Sol",
  isDefault: true,
  modelId: "gpt-5.6-sol",
  options: [],
  providerId: "openai",
});
const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {},
  providerId: "openai",
});

function thread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    lastVisitedAt: null,
    latestRunCompletedAt: null,
    doneAt: null,
    doneReason: null,
    icon: null,
    color: null,
    accessMode: "auto",
    continuationIdentity: codexContinuation,
    askedAt: "2026-09-04T00:00:00.000Z",
    createdAt: "2026-09-04T00:00:00.000Z",
    environmentId: "environment-main",
    harnessInstanceId: "harness-work",
    harnessLabel: "Codex Work",
    id: "thread-1",
    providerSessionId: null,
    inputQueuePaused: false,
    listed: true,
    modelLabel: "GPT-5.6 Sol",
    modelSelection,
    parentThreadId: null,
    pendingRequests: 0,
    purpose: "task",
    runnerLabel: "Main runner",
    status: "failed",
    work: idleTaskWork,
    title: "Ship the fix",
    unread: false,
    updatedAt: "2026-09-05T00:00:00.000Z",
    ...overrides,
  };
}

function placement(overrides: Partial<ThreadPlacementOption> = {}): ThreadPlacementOption {
  return {
    accessModes: [...ThreadAccessModeSchema.options],
    available: true,
    availability: "configured",
    continuationIdentity: codexContinuation,
    detail: "Ready",
    driverKind: "codex",
    accountName: "Codex Work",
    engineName: "Codex",
    defaultAccount: true,
    environmentId: "environment-main",
    environmentKind: "main",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: "harness-work",
    models: [solDescriptor],
    modelSelection,
    observedConnections: [],
    setupAvailable: false,
    setupMethods: [],
    source: {
      fields: [],
      kind: "first-party",
      label: "OpenAI",
      quota: "windows",
      sourceId: "openai",
      stateKinds: ["ambient", "isolated"],
    },
    sourceId: "openai",
    whereLabel: "Main",
    ...overrides,
  };
}

// Local times, so what a reader sees does not depend on where the test runs.
const now = new Date(2026, 11, 18, 12, 0).getTime();
const today = new Date(2026, 11, 18, 17, 28).toISOString();
const later = new Date(2026, 11, 21, 17, 28).toISOString();
const ended = new Date(2026, 11, 18, 11, 55).toISOString();
const runId = RunIdSchema.parse("run_00000000-0000-4000-8000-000000000001");
/** Newer runtimes put a narrow no-break space before AM and PM. */
const plain = (text: string | null | undefined) => text?.replaceAll("\u202f", " ") ?? null;

function failedRun(error: Partial<NonNullable<RunEntry["error"]>> = {}, overrides = {}): RunEntry {
  return {
    kind: "run",
    id: `run:${runId}`,
    runId,
    status: "failed",
    createdAt: ended,
    endedAt: ended,
    replyMessageId: null,
    error: {
      code: harnessUsageLimitFailureCode,
      message: "Usage limit reached.",
      providerCode: CHATGPT_USAGE_LIMIT_CODE,
      retryable: false,
      ...error,
    },
    ...overrides,
  };
}

function limited(
  input: {
    readonly resetAt?: string | null;
    readonly scheduled?: boolean;
    readonly thread?: Partial<ThreadSummary>;
    readonly run?: RunEntry;
    readonly placements?: readonly ThreadPlacementOption[];
    readonly heldCount?: number;
    readonly hasPendingRequest?: boolean;
    readonly now?: number;
  } = {},
): UsageLimitRecoveryModel | null {
  const resetAt = input.resetAt === undefined ? later : input.resetAt;
  return usageLimitRecoveryModel({
    thread: thread({
      failureCode: harnessUsageLimitFailureCode,
      latestRunCompletedAt: ended,
      usageLimitResetAt: resetAt,
      limitRecovery:
        input.scheduled === true && resetAt !== null ? { runId, resetAt, autoResume: true } : null,
      ...input.thread,
    }),
    entries: [input.run ?? failedRun()],
    placements: input.placements ?? [placement()],
    heldCount: input.heldCount ?? 0,
    hasPendingRequest: input.hasPendingRequest ?? false,
    now: input.now ?? now,
  });
}

const claude = placement({ driverKind: "claudeAgent", engineName: "Claude" });
const claudeRun = failedRun({ providerCode: null });

describe("usageLimitRecoveryModel", () => {
  it("offers to resume at a reset still ahead", () => {
    const model = limited();
    expect(model).toMatchObject({
      runId,
      driverKind: "codex",
      chatGptKind: "personal",
      title: "ChatGPT usage limit reached",
      detail: null,
      resetPassed: false,
      canSchedule: true,
      scheduled: false,
      resuming: false,
      resumeActionLabel: "Resume at reset",
      holdsMessages: true,
    });
    expect(plain(model?.timing)).toBe("Resets Dec 21, 5:28 PM");
    expect(plain(limited({ resetAt: today })?.timing)).toBe("Resets 5:28 PM");
  });

  it("names the account only while its own reading says it is out", () => {
    const signedIn = (usedPercent: number) =>
      placement({
        observedConnections: [
          {
            accountLabel: "new@example.com",
            connectionSlot: "primary",
            label: "ChatGPT",
            status: "connected",
            usage: {
              limitReached: usedPercent >= 100,
              observedAt: new Date(now).toISOString(),
              windows: [{ label: "weekly", resetsAt: later, usedPercent }],
            },
          },
        ],
      });
    const title = (usedPercent: number, at = now) =>
      limited({ placements: [signedIn(usedPercent)], now: at })?.title;
    expect(title(100)).toBe("ChatGPT usage limit reached for new@example.com");
    // Somebody signed in to another account since: the limit is not this one's.
    expect(title(20)).toBe("ChatGPT usage limit reached");
    expect(title(100, Date.parse(later))).toBe("ChatGPT usage limit reached");
  });

  it("says when a scheduled task goes on, and with what", () => {
    const model = limited({ scheduled: true });
    expect(model).toMatchObject({ scheduled: true, resumeActionLabel: "Cancel auto-resume" });
    expect(plain(model?.timing)).toBe("Resumes Dec 21, 5:28 PM");
    expect(plain(limited({ scheduled: true, heldCount: 1 })?.timing)).toBe(
      "Resumes Dec 21, 5:28 PM with your 1 held message",
    );
    expect(plain(limited({ scheduled: true, resetAt: today, heldCount: 3 })?.timing)).toBe(
      "Resumes 5:28 PM with your 3 held messages",
    );
    // What is held goes nowhere by itself until it is scheduled.
    expect(plain(limited({ heldCount: 2 })?.timing)).toBe("Resets Dec 21, 5:28 PM");
  });

  it("keeps manual resume available when auto-resume is due", () => {
    expect(limited({ scheduled: true, now: Date.parse(later) })).toMatchObject({
      timing: "Auto-resume pending",
      resuming: true,
      resumeActionLabel: null,
      holdsMessages: false,
    });
  });

  it("offers to resume now once an unscheduled reset has passed", () => {
    const model = limited({ now: Date.parse(later) + 60 * 60_000 });
    expect(model).toMatchObject({
      resetPassed: true,
      resuming: false,
      resumeActionLabel: "Resume now",
      holdsMessages: false,
    });
    expect(plain(model?.timing)).toBe("Limit reset 5:28 PM");
    expect(plain(limited({ now: Date.parse(later) + 2 * 86_400_000 })?.timing)).toBe(
      "Limit reset Dec 21, 5:28 PM",
    );
  });

  it("says what to do where no reset is known", () => {
    const unknown = { resetAt: null } as const;
    expect(limited(unknown)).toMatchObject({
      timing: null,
      detail: "Review your usage settings in ChatGPT.",
      canSchedule: false,
      resumeActionLabel: null,
      // Nothing says the limit still stands, so what is held may be tried again.
      holdsMessages: false,
    });
    expect(limited({ ...unknown, placements: [claude], run: claudeRun })).toMatchObject({
      title: "Claude usage limit reached",
      driverKind: "claudeAgent",
      chatGptKind: null,
      timing: null,
      detail: "No reset time given. Send a message to try again.",
    });
  });

  it("asks a workspace's admin, whether or not a reset is known", () => {
    const run = failedRun({ providerCode: CHATGPT_WORKSPACE_USAGE_LIMIT_CODE });
    const detail =
      "You’ve reached your workspace’s limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.";
    expect(limited({ run, resetAt: null })).toMatchObject({
      chatGptKind: "workspace",
      title: "ChatGPT usage limit reached",
      timing: null,
      detail,
      canSchedule: false,
    });
    expect(limited({ run })).toMatchObject({ detail, resumeActionLabel: "Resume at reset" });
  });

  it("sends somebody whose free model is used up to sign in to their own AI", () => {
    const free = ModelSelectionSchema.parse({
      modelId: "hy4-flash-free",
      options: {},
      providerId: "opencode",
    });
    const starter = placement({
      driverKind: "opencode",
      engineName: "OpenCode",
      modelSelection: free,
      sourceId: "local",
    });
    const usedUp = {
      placements: [starter],
      resetAt: null,
      run: claudeRun,
      thread: { harnessLabel: "OpenCode", modelSelection: free },
    };
    const offers = (model: UsageLimitRecoveryModel | null, canRespond = true) =>
      usageLimitActions(model!, { canRespond, copied: false, switchTo: null }).map(
        ({ kind, label, primary }) => [kind, label, primary],
      );
    const first = limited(usedUp);
    // Nobody chose OpenCode, so neither its name nor its mark is shown.
    expect(first).toMatchObject({
      title: "The free model is used up for now",
      detail: "Sign in to your own AI to go on.",
      driverKind: null,
      timing: null,
    });
    expect(offers(first)).toEqual([["sign-in", "Sign in to your AI", true]]);
    expect(offers(first, false)).toEqual([]);
    // With one of their own, the message box already offers it.
    const own = limited({
      ...usedUp,
      placements: [starter, placement({ harnessInstanceId: "harness-own" })],
    });
    expect(own?.detail).toBe("Pick your own AI below and send a message to go on.");
    expect(offers(own)).toEqual([]);
  });

  it("names the engine, or its label once its account is no longer listed", () => {
    expect(limited({ placements: [claude], run: claudeRun })?.title).toBe(
      "Claude usage limit reached",
    );
    expect(limited({ placements: [], run: claudeRun })).toMatchObject({
      title: "Codex Work usage limit reached",
      driverKind: null,
    });
  });

  it("reads a reset from the Run, then from its words, where the task has none", () => {
    expect(limited({ resetAt: null, run: failedRun({ usageLimitResetAt: today }) })?.resetAt).toBe(
      today,
    );
    expect(
      limited({ resetAt: null, run: failedRun({ message: "Try again in 2 hours." }) })?.resetAt,
    ).toBe(new Date(Date.parse(ended) + 2 * 60 * 60_000).toISOString());
  });

  it("does not schedule a done task, one that asks something, or on a window already over", () => {
    expect(limited({ thread: { doneAt: ended } })?.canSchedule).toBe(false);
    expect(limited({ hasPendingRequest: true })).toMatchObject({
      canSchedule: false,
      resumeActionLabel: null,
    });
    expect(limited({ resetAt: ended })?.canSchedule).toBe(false);
  });

  it("offers Resume now when a delayed failure arrives after its reported reset", () => {
    const started = new Date(2026, 11, 18, 10, 0).toISOString();
    const reset = new Date(2026, 11, 18, 11, 0).toISOString();
    const received = new Date(2026, 11, 18, 11, 55).toISOString();
    const model = limited({
      resetAt: reset,
      run: failedRun({}, { createdAt: started, endedAt: received }),
      thread: { latestRunCompletedAt: received },
    });
    expect(model).toMatchObject({
      canSchedule: true,
      resetPassed: true,
      resumeActionLabel: "Resume now",
      holdsMessages: false,
    });
  });

  it("is scheduled only by its own Run and reset", () => {
    const other = RunIdSchema.parse("run_00000000-0000-4000-8000-000000000002");
    for (const limitRecovery of [
      { runId: other, resetAt: later, autoResume: true },
      { runId, resetAt: today, autoResume: true },
      { runId, resetAt: later, autoResume: false },
    ]) {
      expect(limited({ thread: { limitRecovery } })?.scheduled).toBe(false);
      expect(limited({ thread: { limitRecovery }, now: Date.parse(later) })).toMatchObject({
        resumeActionLabel: "Resume now",
        holdsMessages: false,
      });
    }
  });

  it("waits on nothing once the task has gone on or changed accounts", () => {
    expect(limited({ thread: { status: "running" } })).toBeNull();
    expect(limited({ run: failedRun({}, { harnessInstanceId: "harness-personal" }) })).toBeNull();
    expect(limited({ run: failedRun({}, { harnessInstanceId: "harness-work" }) })).not.toBeNull();
    expect(limited({ run: failedRun({ code: "harness_failed" }) })).toBeNull();
  });
});

describe("usageLimitActions", () => {
  const reader = { canRespond: true, copied: false, switchTo: null };
  const labels = (model: UsageLimitRecoveryModel | null, given = {}) =>
    usageLimitActions(model!, { ...reader, ...given }).map(
      ({ label, primary }) => `${label}${primary ? " (primary)" : ""}`,
    );

  it.each(["INCLUDED_AI_LIMIT", "INCLUDED_AI_ENDED"])(
    "keeps the ordinary recovery actions when another provider says %s",
    (message) => {
      const model = limited({ run: failedRun({ message }, { harnessInstanceId: "harness-work" }) });
      expect(model?.included).toBeUndefined();
      expect(labels(model)).toEqual(["Resume at reset (primary)", "Manage usage"]);
    },
  );

  it("keeps waiting optional and never switches to a personal payer automatically", () => {
    const included = (message: string, account = true) =>
      limited({
        thread: {
          modelSelection: ModelSelectionSchema.parse({
            providerId: includedAiProvider,
            modelId: includedAiModel,
            options: {},
          }),
        },
        run: failedRun(
          { message, providerCode: null },
          account ? { harnessInstanceId: "harness-work" } : {},
        ),
        resetAt: null,
      });
    expect(included("INCLUDED_AI_LIMIT", false)?.included).toBeUndefined();
    const model = included("INCLUDED_AI_LIMIT")!;
    expect(model.detail).toContain("Thursday at 18:00 UTC");
    expect(labels(model, { switchTo: "Other" })).toEqual([
      "Wait (primary)",
      "Sign in with your plan",
      "Add a key",
    ]);
    expect(labels(model, { canRespond: false })).toEqual([]);
    expect(labels(model, { plansBlocked: true })).toEqual(["Wait (primary)", "Add a key"]);
    const ended = included("INCLUDED_AI_ENDED");
    expect(labels(ended)).toEqual(["Sign in with your plan (primary)", "Add a key"]);
    expect(labels(ended, { plansBlocked: true })).toEqual(["Add a key (primary)"]);
  });
  const workspaceRun = failedRun({ providerCode: CHATGPT_WORKSPACE_USAGE_LIMIT_CODE });

  it("leads with going on, and steps back once that is settled", () => {
    expect(labels(limited(), { switchTo: "Codex Personal" })).toEqual([
      "Resume at reset (primary)",
      "Manage usage",
      "Switch to Codex Personal",
    ]);
    expect(labels(limited({ scheduled: true }))).toEqual(["Cancel auto-resume", "Manage usage"]);
    expect(labels(limited({ now: Date.parse(later) }))).toEqual([
      "Resume now (primary)",
      "Manage usage",
    ]);
    expect(labels(limited({ scheduled: true, now: Date.parse(later) }))).toEqual([]);
    expect(labels(limited({ placements: [claude], run: claudeRun }))).toEqual([
      "Resume at reset (primary)",
    ]);
  });

  it("asks a workspace's admin first only when there is nothing to schedule", () => {
    expect(labels(limited({ run: workspaceRun, resetAt: null }))).toEqual([
      "Copy request for admin (primary)",
    ]);
    expect(labels(limited({ run: workspaceRun, resetAt: null }), { copied: true })).toEqual([
      "Copy again",
    ]);
    expect(labels(limited({ run: workspaceRun }))).toEqual([
      "Resume at reset (primary)",
      "Copy request for admin",
    ]);
  });

  it("keeps only what needs no Host when the reader cannot answer", () => {
    const away = { canRespond: false, switchTo: "Codex Personal" };
    expect(labels(limited(), away)).toEqual(["Manage usage"]);
    expect(labels(limited({ run: workspaceRun }), away)).toEqual([
      "Copy request for admin (primary)",
    ]);
  });
});

describe("taskUsageLimitLabel", () => {
  const label = (resetAt: string | null, scheduled: boolean, at = now) =>
    plain(taskUsageLimitLabel({ resetAt, scheduled }, at));
  const day = (date: number) => new Date(2026, 11, date, 17, 28).toISOString();

  it("says when a scheduled task goes on, as near as the reader needs", () => {
    expect(label(today, true)).toBe("Resumes 5:28 PM");
    expect(label(day(21), true)).toBe("Resumes Mon");
    expect(label(day(24), true)).toBe("Resumes Dec 24");
    expect(label(day(31), true)).toBe("Resumes Dec 31");
    expect(label(today, true, Date.parse(today))).toBe("Auto-resume pending");
  });

  it("stays quiet about an unscheduled one until it can go on", () => {
    expect(label(null, false)).toBe("Limited");
    expect(label(null, true)).toBe("Limited");
    expect(label(later, false)).toBe("Limited");
    expect(label(later, false, Date.parse(later))).toBe("Ready to resume");
  });
});
