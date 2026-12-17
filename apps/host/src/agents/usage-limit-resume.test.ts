import type {
  EnvironmentId,
  HarnessInstanceId,
  ModelSelection,
  RequestId,
  ThreadId,
} from "@opensteer/core";
import {
  usageLimitLiftsAt,
  usageResetGraceMs,
  type HarnessInstanceCatalog,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { UsageLimitResume, usageLimitResumeAt, type UsageLimitAsk } from "./usage-limit-resume.js";

const model = { modelId: "gpt-test", providerId: "openai", options: {} } as ModelSelection;
const at = (iso: string) => Date.parse(iso);
const failedAt = new Date("2026-12-16T12:00:00.000Z");

function reading(
  windows: readonly {
    readonly resetsAt: string | null;
    readonly usedPercent: number;
    readonly scope?: { kind: "model"; modelId: string; providerId: string };
    readonly providerIds?: string[];
  }[],
  observedAt = "2026-12-16T12:00:05.000Z",
) {
  return {
    limitReached: windows.some((window) => window.usedPercent >= 100),
    observedAt,
    windows: windows.map((window, index) => ({ label: `w${index}`, ...window })),
  };
}

function catalog(usage: ReturnType<typeof reading> | undefined): HarnessInstanceCatalog {
  return {
    connections: [
      {
        connectionSlot: "primary",
        label: "Codex",
        status: "connected",
        ...(usage ? { usage } : {}),
      },
    ],
    detail: "Ready",
    status: "ready",
  } as unknown as HarnessInstanceCatalog;
}

function ask(overrides: Partial<UsageLimitAsk> = {}): UsageLimitAsk {
  return {
    requestId: "req_1" as RequestId,
    threadId: "thr_1" as ThreadId,
    harnessInstanceId: "hin_1" as HarnessInstanceId,
    environmentId: "env_1" as EnvironmentId,
    modelSelection: model,
    pausedAt: failedAt,
    createdAt: failedAt,
    resumesAt: null,
    ...overrides,
  };
}

describe("when a usage limit lifts", () => {
  it("waits for the latest exhausted window that constrains the model, never a healthy one", () => {
    expect(
      usageLimitLiftsAt(
        reading([
          { resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 },
          { resetsAt: "2026-12-20T00:00:00.000Z", usedPercent: 40 },
        ]),
        model,
      ),
    ).toBe(at("2026-12-16T15:00:00.000Z"));
    expect(
      usageLimitLiftsAt(
        reading([
          { resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 },
          { resetsAt: "2026-12-20T00:00:00.000Z", usedPercent: 100 },
        ]),
        model,
      ),
    ).toBe(at("2026-12-20T00:00:00.000Z"));
  });

  it("ignores a window for another model or provider pool", () => {
    expect(
      usageLimitLiftsAt(
        reading([
          {
            resetsAt: "2026-12-16T15:00:00.000Z",
            usedPercent: 100,
            scope: { kind: "model", modelId: "other", providerId: "openai" },
          },
          { resetsAt: "2026-12-16T16:00:00.000Z", usedPercent: 100, providerIds: ["google"] },
        ]),
        model,
      ),
    ).toBeNull();
  });

  it("never dates an account blocked as a whole that no account-wide window dates", () => {
    const modelWindow = {
      resetsAt: "2026-12-16T15:00:00.000Z",
      usedPercent: 100,
      scope: { kind: "model" as const, modelId: model.modelId, providerId: model.providerId },
    };
    // The model's own window would lift at 15:00, but the account stays blocked.
    expect(usageLimitLiftsAt({ ...reading([modelWindow]), limitReached: true }, model)).toBeNull();
    expect(usageLimitLiftsAt({ ...reading([modelWindow]), limitReached: false }, model)).toBe(
      at("2026-12-16T15:00:00.000Z"),
    );
  });

  it("never dates a limit with an exhausted window that has no reset", () => {
    expect(
      usageLimitLiftsAt(
        reading([
          { resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 },
          { resetsAt: null, usedPercent: 100 },
        ]),
        model,
      ),
    ).toBeNull();
  });

  it("reads windows at the reading's own time, so the answer stays put as they pass", () => {
    const usage = reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-17T00:00:00.000Z"));
      expect(usageLimitLiftsAt(usage, model)).toBe(at("2026-12-16T15:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("continuing a task paused by a usage limit", () => {
  it("continues a little after the reset that comes after the refusal", () => {
    const usage = reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]);
    expect(usageLimitResumeAt(ask(), catalog(usage))).toBe(
      at("2026-12-16T15:00:00.000Z") + usageResetGraceMs,
    );
  });

  it("never wakes a task into the same limit: a reset at or before the refusal is not armed", () => {
    // A provider that has not rolled its window over still reports the reset that just passed.
    const stale = reading([{ resetsAt: "2026-12-16T11:59:00.000Z", usedPercent: 100 }]);
    expect(usageLimitResumeAt(ask(), catalog(stale))).toBeNull();
    expect(usageLimitResumeAt(ask(), catalog(undefined))).toBeNull();
    expect(usageLimitResumeAt(ask({ modelSelection: null }), catalog(stale))).toBeNull();
    expect(usageLimitResumeAt(ask(), null)).toBeNull();
  });

  it("dates a short limit that reset before the ask opened, from when the refused Run started", () => {
    // The refusal's reset, read as the refusal saw it, passed before the Home opened the ask.
    const refusal = reading(
      [{ resetsAt: "2026-12-16T12:00:00.600Z", usedPercent: 100 }],
      "2026-12-16T12:00:00.000Z",
    );
    expect(usageLimitResumeAt(ask({ pausedAt: failedAt }), catalog(refusal))).toBe(
      at("2026-12-16T12:00:00.600Z") + usageResetGraceMs,
    );
  });

  it("arms the earliest reset and continues only what is due, one task and account at a time", async () => {
    const usage = (reset: string) => catalog(reading([{ resetsAt: reset, usedPercent: 100 }]));
    const catalogs: Record<string, HarnessInstanceCatalog> = {
      hin_1: usage("2026-12-16T15:00:00.000Z"),
      hin_2: usage("2026-12-16T18:00:00.000Z"),
    };
    const asks = [
      ask({ requestId: "req_1" as RequestId }),
      ask({ requestId: "req_2" as RequestId }),
      ask({ requestId: "req_3" as RequestId, threadId: "thr_2" as ThreadId }),
      ask({ requestId: "req_4" as RequestId, harnessInstanceId: "hin_2" as HarnessInstanceId }),
    ];
    const catalogRead = vi.fn(
      async (_environmentId: EnvironmentId, harnessInstanceId: HarnessInstanceId) =>
        catalogs[harnessInstanceId] ?? null,
    );
    const resume = vi.fn(
      async (
        _harnessInstanceId: HarnessInstanceId,
        _threadId: ThreadId,
        requestIds: readonly RequestId[],
        _now: Date,
      ) => requestIds.length,
    );
    const scheduler = new UsageLimitResume({
      asks: async () => asks,
      catalog: catalogRead,
      date: async () => true,
      resume,
    });
    expect(await scheduler.next()).toEqual(
      new Date(at("2026-12-16T15:00:00.000Z") + usageResetGraceMs),
    );
    // One reading per account, however many tasks it paused.
    expect(catalogRead).toHaveBeenCalledTimes(2);
    expect(await scheduler.settle(new Date("2026-12-16T15:00:00.000Z"))).toBe(0);
    expect(resume).not.toHaveBeenCalled();
    const due = new Date("2026-12-16T15:01:00.000Z");
    expect(await scheduler.settle(due)).toBe(3);
    expect(resume.mock.calls).toEqual([
      ["hin_1", "thr_1", ["req_1", "req_2"], due],
      ["hin_1", "thr_2", ["req_3"], due],
    ]);
  });

  /** A scheduler over one stored ask, which `date` writes back as the store does. */
  function storedAsk(
    read: () => HarnessInstanceCatalog | null,
    overrides: Partial<UsageLimitAsk> = {},
  ) {
    let stored = ask(overrides);
    const date = vi.fn(async (_requestId: RequestId, resumesAt: Date | null) => {
      stored = { ...stored, resumesAt };
      return true;
    });
    const resume = vi.fn(async () => 1);
    const scheduler = new UsageLimitResume({
      asks: async () => [stored],
      catalog: async () => read(),
      date,
      resume,
    });
    return { date, resume, scheduler, stored: () => stored };
  }

  it("keeps the reset it dated when a later reading no longer shows the limit", async () => {
    let current: HarnessInstanceCatalog | null = catalog(
      reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]),
    );
    const { date, resume, scheduler, stored } = storedAsk(() => current);
    const resumesAt = new Date(at("2026-12-16T15:00:00.000Z") + usageResetGraceMs);
    expect(await scheduler.next()).toEqual(resumesAt);
    expect(stored().resumesAt).toEqual(resumesAt);
    // After the reset the account reads healthy, or the Home restarted with no reading yet.
    current = catalog(
      reading(
        [{ resetsAt: "2026-12-16T20:00:00.000Z", usedPercent: 3 }],
        "2026-12-16T15:00:10.000Z",
      ),
    );
    expect(await scheduler.next()).toEqual(resumesAt);
    current = null;
    expect(await scheduler.next()).toEqual(resumesAt);
    expect(date).toHaveBeenCalledTimes(1);
    expect(await scheduler.settle(new Date(resumesAt.getTime() + 1_000))).toBe(1);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("moves a dated reset only later, never earlier", async () => {
    let current = catalog(reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]));
    const { date, scheduler, stored } = storedAsk(() => current);
    await scheduler.next();
    // A longer window runs out too: the task waits for it.
    current = catalog(
      reading([
        { resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 },
        { resetsAt: "2026-12-20T00:00:00.000Z", usedPercent: 100 },
      ]),
    );
    const later = new Date(at("2026-12-20T00:00:00.000Z") + usageResetGraceMs);
    expect(await scheduler.next()).toEqual(later);
    expect(stored().resumesAt).toEqual(later);
    // A reading that dates an earlier reset does not bring it back.
    current = catalog(reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]));
    expect(await scheduler.next()).toEqual(later);
    expect(date).toHaveBeenCalledTimes(2);
  });

  it("withdraws its time when a reading before the reset finds the account blocked with no reset", async () => {
    const dated = catalog(reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]));
    let current: HarnessInstanceCatalog | null = dated;
    const { date, scheduler, stored } = storedAsk(() => current);
    const resumesAt = new Date(at("2026-12-16T15:00:00.000Z") + usageResetGraceMs);
    expect(await scheduler.next()).toEqual(resumesAt);
    // The whole account is now blocked and nothing dates it: no continuation into it.
    current = catalog({ ...reading([], "2026-12-16T13:00:00.000Z"), limitReached: true });
    expect(await scheduler.next()).toBeNull();
    expect(date).toHaveBeenLastCalledWith("req_1", null);
    expect(stored().resumesAt).toBeNull();
    expect(await scheduler.settle(new Date("2026-12-16T16:00:00.000Z"))).toBe(0);
    // A reading that dates it again arms it again.
    current = catalog(
      reading(
        [{ resetsAt: "2026-12-17T00:00:00.000Z", usedPercent: 100 }],
        "2026-12-16T14:00:00.000Z",
      ),
    );
    expect(await scheduler.next()).toEqual(
      new Date(at("2026-12-17T00:00:00.000Z") + usageResetGraceMs),
    );
  });

  it("keeps its time for a reading taken while the refused Run ran, before the ask opened", async () => {
    let current: HarnessInstanceCatalog | null = catalog(
      reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]),
    );
    const { date, scheduler } = storedAsk(() => current, {
      pausedAt: new Date("2026-12-16T11:59:00.000Z"),
    });
    const resumesAt = new Date(at("2026-12-16T15:00:00.000Z") + usageResetGraceMs);
    expect(await scheduler.next()).toEqual(resumesAt);
    current = catalog({ ...reading([], "2026-12-16T11:59:30.000Z"), limitReached: true });
    expect(await scheduler.next()).toEqual(resumesAt);
    expect(date).toHaveBeenCalledTimes(1);
  });

  it("keeps its time for readings that cannot speak to the reset it waits for", async () => {
    const blocked = (observedAt: string) =>
      catalog({ ...reading([], observedAt), limitReached: true });
    let current: HarnessInstanceCatalog | null = catalog(
      reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]),
    );
    const { date, scheduler } = storedAsk(() => current);
    const resumesAt = new Date(at("2026-12-16T15:00:00.000Z") + usageResetGraceMs);
    expect(await scheduler.next()).toEqual(resumesAt);
    // Taken before the pause: older than the refusal itself.
    current = blocked("2026-12-16T11:00:00.000Z");
    expect(await scheduler.next()).toEqual(resumesAt);
    // Taken after the reset: a provider late to roll over, which the continuation's run answers.
    current = blocked("2026-12-16T15:00:10.000Z");
    expect(await scheduler.next()).toEqual(resumesAt);
    // A spent window for another model does not block this one.
    current = catalog({
      ...reading(
        [
          {
            resetsAt: null,
            usedPercent: 100,
            scope: { kind: "model", modelId: "other", providerId: "openai" },
          },
        ],
        "2026-12-16T13:00:00.000Z",
      ),
      limitReached: false,
    });
    expect(await scheduler.next()).toEqual(resumesAt);
    expect(date).toHaveBeenCalledTimes(1);
  });
});
