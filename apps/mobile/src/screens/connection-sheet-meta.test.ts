import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("@opensteer/client/react", () => ({ useClientConnection: () => ({}) }));
vi.mock("@opensteer/client/feedback", () => ({
  feedbackActions: {},
  presentClientIssue: () => ({}),
  presentConnectionDetail: () => ({}),
}));
vi.mock("../threads/deployment-mark.js", () => ({ DeploymentMarkView: () => null }));
vi.mock("../ui/connection-details.js", () => ({ ConnectionDetails: () => null }));
vi.mock("../ui/connection-live.js", () => ({ shellIssue: () => null }));
vi.mock("../ui/shell-gate.js", () => ({ useShellGate: () => undefined }));
vi.mock("../ui/connection-shell.js", () => ({
  shellAction: () => null,
  useShellSessions: () => [],
}));
vi.mock("../ui/sheet-bar.js", () => ({ SheetBar: () => null }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const trips = [
  { from: "America/Los_Angeles", to: "America/New_York" },
  { from: "America/New_York", to: "America/Los_Angeles" },
  { from: "Asia/Tokyo", to: "America/Los_Angeles" },
  { from: "America/Los_Angeles", to: "Asia/Tokyo" },
];

describe("connectionMeta after travel and DST", () => {
  it.each(trips)(
    "formats today clock, midnight boundary, and weekday in arrival zone after $from → $to",
    async ({ from, to }) => {
      vi.stubEnv("TZ", from);
      const retained = await import("./connection-sheet.js");

      // Same-day clock check
      const sameDayAt = Date.parse("2027-01-10T18:15:00.000Z");
      const sameDayNow = new Date("2027-01-10T19:00:00.000Z");
      const beforeClock = retained.connectionMeta(
        { lastConnectedAt: sameDayAt, route: "connect" },
        sameDayNow,
      );

      // Midnight crossing + weekday check (05:15Z = Jan 9 21:15 LA / Jan 10 00:15 NY / Jan 10 14:15 Tokyo)
      const midnightAt = Date.parse("2027-01-10T05:15:00.000Z");
      const midnightNow = new Date("2027-01-10T06:00:00.000Z");
      const threeDaysLater = new Date("2027-01-13T18:00:00.000Z");
      const tenDaysLater = new Date("2027-01-20T18:00:00.000Z");

      vi.stubEnv("TZ", to);
      vi.resetModules();
      const fresh = await import("./connection-sheet.js");
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(to);

      const expectedClock = fresh.connectionMeta(
        { lastConnectedAt: sameDayAt, route: "connect" },
        sameDayNow,
      );
      expect(expectedClock).not.toBe(beforeClock);
      expect(
        retained.connectionMeta({ lastConnectedAt: sameDayAt, route: "connect" }, sameDayNow),
      ).toBe(expectedClock);

      expect(
        retained.connectionMeta({ lastConnectedAt: midnightAt, route: null }, midnightNow),
      ).toBe(fresh.connectionMeta({ lastConnectedAt: midnightAt, route: null }, midnightNow));

      expect(
        retained.connectionMeta({ lastConnectedAt: midnightAt, route: null }, threeDaysLater),
      ).toBe(fresh.connectionMeta({ lastConnectedAt: midnightAt, route: null }, threeDaysLater));

      expect(
        retained.connectionMeta({ lastConnectedAt: midnightAt, route: null }, tenDaysLater),
      ).toBe(fresh.connectionMeta({ lastConnectedAt: midnightAt, route: null }, tenDaysLater));
    },
  );

  it("labels yesterday and 7-days-ago accurately across spring-forward and fall-back DST", async () => {
    vi.stubEnv("TZ", "America/New_York");
    const { connectionMeta } = await import("./connection-sheet.js");

    // 2027-03-14 is spring-forward (23h day) in America/New_York.
    const springAt = Date.parse("2027-03-14T15:00:00.000Z");
    expect(
      connectionMeta(
        { lastConnectedAt: springAt, route: "private-network" },
        new Date("2027-03-15T15:00:00.000Z"),
      ),
    ).toBe("Last connected yesterday · on your network");

    // Exactly 7 local calendar days later (Sun Mar 21 vs Sun Mar 14 = 167h) must not print "Sunday".
    const sevenDaysAfterSpring = connectionMeta(
      { lastConnectedAt: springAt, route: null },
      new Date("2027-03-21T15:00:00.000Z"),
    );
    expect(sevenDaysAfterSpring).not.toBe("Last connected Sunday");
    expect(sevenDaysAfterSpring).toContain("14");

    // 2027-11-07 is fall-back (25h day) in America/New_York.
    const fallAt = Date.parse("2027-11-07T16:00:00.000Z");
    expect(
      connectionMeta(
        { lastConnectedAt: fallAt, route: "same-computer" },
        new Date("2027-11-08T16:00:00.000Z"),
      ),
    ).toBe("Last connected yesterday · on this computer");

    expect(connectionMeta({ lastConnectedAt: null, route: null })).toBeNull();
  });
});
