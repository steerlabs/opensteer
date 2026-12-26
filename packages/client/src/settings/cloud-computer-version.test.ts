import { describe, expect, it } from "vitest";
import { reportTime } from "@opensteer/protocol/problems";
import { cloudComputerVersion } from "./index.js";

const now = new Date(2026, 11, 26, 12);
const switchResult = {
  result: "updated",
  fromVersion: "0.2.235",
  toVersion: "0.2.236",
  at: reportTime(new Date(2026, 11, 26, 9)),
};
const report = (lastUpdate?: unknown, version = "0.2.236", home = "cloud-computer") =>
  JSON.stringify({ schema: 1, home, version, lastUpdate, problems: [], futureField: true });

describe("the version shown in About", () => {
  it("names the running release and dates a real switch in the viewer’s calendar", () => {
    expect(cloudComputerVersion(report(switchResult), now)).toEqual({
      title: "Cloud Computer · 0.2.236",
      detail: `Updated today, ${new Date(switchResult.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`,
    });
    expect(cloudComputerVersion(report(switchResult), new Date(2026, 11, 27, 8))?.detail).toContain(
      "Updated yesterday,",
    );
    expect(
      cloudComputerVersion(report(switchResult), new Date("2027-01-03T12:00:00Z"))?.detail,
    ).toContain("2026");
  });
  it("never dates a routine check, unfinished publication, stale result or invalid time", () => {
    for (const update of [
      undefined,
      { ...switchResult, fromVersion: undefined },
      { ...switchResult, toVersion: "0.2.240" },
      { ...switchResult, result: "waiting" },
      { ...switchResult, result: "feed-older" },
      { ...switchResult, at: "2026-12-27T09:00:00Z" },
      { ...switchResult, at: "2026-02-31T09:00:00Z" },
      { ...switchResult, result: "future" },
      { result: "failed", at: switchResult.at },
    ])
      expect(cloudComputerVersion(report(update), now)).toEqual({
        title: "Cloud Computer · 0.2.236",
        detail: null,
      });
  });
  it("never shows the failed target as installed or promises a retry", () => {
    for (const result of ["failed", "rolled-back", "not-retried"]) {
      const update = { ...switchResult, result };
      expect(cloudComputerVersion(report(update, "0.2.235"), now)).toEqual({
        title: "Cloud Computer · 0.2.235",
        detail:
          result === "not-retried"
            ? "Still running the previous version."
            : "The last update didn’t install.",
      });
      expect(cloudComputerVersion(report(update), now)?.detail).toBeNull();
    }
  });
  it("omits an unknown release, unrelated host or unreadable preview", () => {
    for (const body of [
      null,
      "bad",
      "null",
      report(undefined, "0.0.0"),
      report(undefined, "invalid"),
      report(undefined, "1.0.0", "server"),
    ]) {
      expect(cloudComputerVersion(body, now)).toBeNull();
    }
  });
});
