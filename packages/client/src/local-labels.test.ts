import type { AgentOperationTarget, AgentOperationView } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskRow } from "./host/task-list.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const studio = { id: "rnr_00000000-0000-4000-8000-0000000000c1", name: "Studio Mac" };
const personal = {
  grant: { kind: "browser-profile", profileId: "bpr_personal" },
  name: "Personal",
  device: studio,
} as AgentOperationTarget;

function operation(id: string, createdAt: string): AgentOperationView {
  return {
    id,
    tool: "browser_use",
    target: personal,
    mode: "auto",
    effect: "write",
    state: "completed",
    decision: { by: "full-access" },
    outcome: "completed",
    requestId: null,
    createdAt,
    handedOffAt: createdAt,
    completedAt: createdAt,
  } as AgentOperationView;
}

function doneRow(threadId: string, doneAt: string): TaskRow {
  return { threadId, doneAt } as TaskRow;
}

const shortHops = [
  { from: "America/Los_Angeles", to: "America/New_York" },
  { from: "America/New_York", to: "America/Los_Angeles" },
];

const longHops = [
  { from: "Asia/Tokyo", to: "America/Los_Angeles" },
  { from: "America/Los_Angeles", to: "Asia/Tokyo" },
];

describe("agentClockTime after travel and DST", () => {
  it.each([...shortHops, ...longHops])(
    "formats step times and workTrace ranges in arrival zone after $from → $to",
    async ({ from, to }) => {
      vi.stubEnv("TZ", from);
      const retained = await import("./host/agent-work-trace.js");
      // 05:05Z is 9:05 PM Jan 9 in LA, 12:05 AM Jan 10 in NY, 2:05 PM Jan 10 in Tokyo.
      const midnightIso = "2027-01-10T05:05:00.000Z";
      const laterIso = "2027-01-10T05:25:00.000Z";
      const before = retained.agentClockTime(midnightIso);
      const events = [operation("aop_1", midnightIso), operation("aop_2", laterIso)];
      const single = retained.workTrace(events.slice(0, 1)).stretches[0]!;
      const range = retained.workTrace(events).stretches[0]!;
      expect(single.time).toBe(before);
      expect(range.time).toBe(`${before}–${retained.agentClockTime(laterIso)}`);

      vi.stubEnv("TZ", to);
      vi.resetModules();
      const fresh = await import("./host/agent-work-trace.js");
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(to);
      const expected = fresh.agentClockTime(midnightIso);
      expect(expected).not.toBe(before);
      expect(retained.agentClockTime(midnightIso)).toBe(expected);
      expect(retained.agentClockTime("not-a-date")).toBe("");

      const expectedTime = fresh.workTrace(events).stretches[0]?.time;
      expect(expectedTime).toBe(`${expected}–${fresh.agentClockTime(laterIso)}`);
      expect(retained.workTrace(events).stretches[0]?.time).toBe(expectedTime);
      // Expanding a visit reads the same history row that was shown before travel.
      expect(single.time).toBe(retained.agentClockTime(single.steps[0]!.startedAt));
      expect(range.time).toBe(expectedTime);
    },
  );

  it("formats step times accurately across DST spring-forward and fall-back", async () => {
    vi.stubEnv("TZ", "America/New_York");
    const mod = await import("./host/agent-work-trace.js");
    // 06:30Z on 2027-03-14 is 1:30 AM EST (before 2 AM jump); 07:30Z is 3:30 AM EDT (after jump).
    expect(mod.agentClockTime("2027-03-14T06:30:00.000Z")).toMatch(/1:30/u);
    expect(mod.agentClockTime("2027-03-14T07:30:00.000Z")).toMatch(/3:30/u);
    // 05:30Z on 2027-11-07 is 1:30 AM EDT; 06:30Z is 1:30 AM EST (repeated hour).
    expect(mod.agentClockTime("2027-11-07T05:30:00.000Z")).toMatch(/1:30/u);
    expect(mod.agentClockTime("2027-11-07T06:30:00.000Z")).toMatch(/1:30/u);
  });
});

describe("conversationTimeLabel after travel and DST", () => {
  it.each(shortHops)(
    "matches a fresh module across $from → $to including midnight",
    async ({ from, to }) => {
      vi.stubEnv("TZ", from);
      const retained = await import("./host/conversation-presentation.js");
      // 05:15Z is 21:15 Jan 9 in LA and 00:15 Jan 10 in NY.
      const midnightCrossing = Date.parse("2027-01-10T05:15:00.000Z");
      const now = Date.parse("2027-01-10T06:00:00.000Z");
      const before = retained.conversationTimeLabel(midnightCrossing, now);

      vi.stubEnv("TZ", to);
      vi.resetModules();
      const fresh = await import("./host/conversation-presentation.js");
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(to);
      const afterFresh = fresh.conversationTimeLabel(midnightCrossing, now);
      expect(afterFresh).not.toBe(before);
      expect(retained.conversationTimeLabel(midnightCrossing, now)).toBe(afterFresh);

      const threeDaysLater = Date.parse("2027-01-13T18:00:00.000Z");
      const tenDaysLater = Date.parse("2027-01-20T18:00:00.000Z");
      expect(retained.conversationTimeLabel(midnightCrossing, threeDaysLater)).toBe(
        fresh.conversationTimeLabel(midnightCrossing, threeDaysLater),
      );
      expect(retained.conversationTimeLabel(midnightCrossing, tenDaysLater)).toBe(
        fresh.conversationTimeLabel(midnightCrossing, tenDaysLater),
      );
    },
  );

  it.each(longHops)(
    "keeps weekday and month-day aligned with local time after >12h flight $from → $to",
    async ({ from, to }) => {
      vi.stubEnv("TZ", from);
      const retained = await import("./host/conversation-presentation.js");
      // 2027-01-10T18:00Z is Sun Jan 10 10:00 LA and Mon Jan 11 03:00 Tokyo.
      const at = Date.parse("2027-01-10T18:00:00.000Z");
      const fourDaysLater = Date.parse("2027-01-14T18:00:00.000Z");
      const tenDaysLater = Date.parse("2027-01-20T18:00:00.000Z");
      const beforeWeekday = retained.conversationTimeLabel(at, fourDaysLater);
      const beforeMonthDay = retained.conversationTimeLabel(at, tenDaysLater);

      vi.stubEnv("TZ", to);
      vi.resetModules();
      const fresh = await import("./host/conversation-presentation.js");
      const expectedWeekday = fresh.conversationTimeLabel(at, fourDaysLater);
      const expectedMonthDay = fresh.conversationTimeLabel(at, tenDaysLater);
      expect(expectedWeekday).not.toBe(beforeWeekday);
      expect(expectedMonthDay).not.toBe(beforeMonthDay);
      expect(retained.conversationTimeLabel(at, fourDaysLater)).toBe(expectedWeekday);
      expect(retained.conversationTimeLabel(at, tenDaysLater)).toBe(expectedMonthDay);
    },
  );

  it("handles DST spring-forward and fall-back day boundaries", async () => {
    vi.stubEnv("TZ", "America/New_York");
    const mod = await import("./host/conversation-presentation.js");
    // 2027-03-14 is spring-forward (23h day) in America/New_York.
    const springDay = Date.parse("2027-03-14T15:00:00.000Z");
    const afterSpring = Date.parse("2027-03-15T15:00:00.000Z");
    const weekAfterSpring = Date.parse("2027-03-21T15:00:00.000Z");
    expect(mod.conversationTimeLabel(springDay, afterSpring)).toBe("Yesterday 11:00");
    expect(mod.conversationTimeLabel(springDay, weekAfterSpring)).not.toMatch(/^Sunday /u);

    // 2027-11-07 is fall-back (25h day) in America/New_York.
    const fallDay = Date.parse("2027-11-07T16:00:00.000Z");
    const afterFall = Date.parse("2027-11-08T16:00:00.000Z");
    expect(mod.conversationTimeLabel(fallDay, afterFall)).toBe("Yesterday 11:00");
  });
});

describe("agentHistoryDayLabel after travel and DST", () => {
  it.each([...shortHops, ...longHops])(
    "labels history day headings in arrival zone after $from → $to",
    async ({ from, to }) => {
      vi.stubEnv("TZ", from);
      const retained = await import("./host/agent-view.js");

      vi.stubEnv("TZ", to);
      vi.resetModules();
      const fresh = await import("./host/agent-view.js");

      // Events spanning UTC hours that sit on opposite calendar days across LA/NY and LA/Tokyo.
      const events = [
        operation("aop_1", "2027-01-09T04:00:00.000Z"),
        operation("aop_2", "2027-01-10T05:30:00.000Z"),
        operation("aop_3", "2027-01-10T18:00:00.000Z"),
      ];
      const page = { operations: events, commands: [], nextBefore: null };
      const now = new Date("2027-01-20T18:00:00.000Z");

      const retainedHistory = retained.agentHistory({ page, loadingMore: false, failed: false });
      const freshHistory = fresh.agentHistory({ page, loadingMore: false, failed: false });

      const retainedLabels = retainedHistory.days.map((day) =>
        retained.agentHistoryDayLabel(day, now),
      );
      const freshLabels = freshHistory.days.map((day) => fresh.agentHistoryDayLabel(day, now));
      expect(retainedLabels).toEqual(freshLabels);
      // Distinct local calendar days must never collapse onto duplicate headings.
      expect(new Set(retainedLabels).size).toBe(retainedLabels.length);
    },
  );

  it("keeps Today, Yesterday, and earlier headings accurate across DST transitions", async () => {
    vi.stubEnv("TZ", "America/New_York");
    const mod = await import("./host/agent-view.js");
    const springNext = new Date("2027-03-15T15:00:00.000Z");
    expect(
      mod.agentHistoryDayLabel({ when: new Date("2027-03-15T05:00:00.000Z") }, springNext),
    ).toBe("Today");
    expect(
      mod.agentHistoryDayLabel({ when: new Date("2027-03-14T15:00:00.000Z") }, springNext),
    ).toBe("Yesterday");

    const fallNext = new Date("2027-11-08T16:00:00.000Z");
    expect(mod.agentHistoryDayLabel({ when: new Date("2027-11-07T16:00:00.000Z") }, fallNext)).toBe(
      "Yesterday",
    );
  });
});

describe("doneDays DST and travel boundaries", () => {
  it("groups Done tasks by local calendar days across spring-forward and fall-back DST", async () => {
    vi.stubEnv("TZ", "America/New_York");
    const { doneDays } = await import("./host/task-list.js");

    // Spring-forward: Sun 2027-03-14 is 23h in NY.
    // On Wed 2027-03-17, 6 calendar days back is Thu 2027-03-11 00:00 EST (05:00Z).
    const springNow = Date.parse("2027-03-17T16:00:00.000Z");
    const springRows = [
      doneRow("t_today", "2027-03-17T04:30:00.000Z"), // Wed Mar 17 00:30 EDT -> Today
      doneRow("t_week_start", "2027-03-11T05:30:00.000Z"), // Thu Mar 11 00:30 EST -> This week
      doneRow("t_earlier_edge", "2027-03-11T04:30:00.000Z"), // Wed Mar 10 23:30 EST -> Earlier
    ];
    const springGroups = Object.fromEntries(
      doneDays(springRows, springNow).map((group) => [
        group.id,
        group.rows.map((row) => row.threadId),
      ]),
    );
    expect(springGroups).toEqual({
      today: ["t_today"],
      week: ["t_week_start"],
      earlier: ["t_earlier_edge"],
    });

    // Fall-back: Sun 2027-11-07 is 25h in NY.
    // On Wed 2027-11-10, 6 calendar days back is Thu 2027-11-04 00:00 EDT (04:00Z).
    const fallNow = Date.parse("2027-11-10T17:00:00.000Z");
    const fallRows = [
      doneRow("f_today", "2027-11-10T05:30:00.000Z"), // Wed Nov 10 00:30 EST -> Today
      doneRow("f_week_edge", "2027-11-04T04:30:00.000Z"), // Thu Nov 4 00:30 EDT -> This week
      doneRow("f_earlier", "2027-11-04T03:30:00.000Z"), // Wed Nov 3 23:30 EDT -> Earlier
    ];
    const fallGroups = Object.fromEntries(
      doneDays(fallRows, fallNow).map((group) => [group.id, group.rows.map((row) => row.threadId)]),
    );
    expect(fallGroups).toEqual({
      today: ["f_today"],
      week: ["f_week_edge"],
      earlier: ["f_earlier"],
    });
  });

  it.each([...shortHops, ...longHops])(
    "re-buckets midnight Done rows in the arrival zone after $from → $to",
    async ({ from, to }) => {
      vi.stubEnv("TZ", from);
      const retained = await import("./host/task-list.js");
      const now = Date.parse("2027-01-10T18:00:00.000Z");
      const rows = [
        doneRow("r_midnight_ny", "2027-01-10T05:30:00.000Z"),
        doneRow("r_midnight_tokyo", "2027-01-10T16:00:00.000Z"),
      ];

      vi.stubEnv("TZ", to);
      vi.resetModules();
      const fresh = await import("./host/task-list.js");
      expect(retained.doneDays(rows, now)).toEqual(fresh.doneDays(rows, now));
    },
  );
});
