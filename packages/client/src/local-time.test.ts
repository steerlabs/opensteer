import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const trips = [
  { from: "America/Los_Angeles", to: "America/New_York", now: "2027-01-10T05:00Z" },
  { from: "America/New_York", to: "America/Los_Angeles", now: "2027-01-10T04:00Z" },
];

it.each(trips)(
  "shows the same reminder after $from → $to as a fresh tab",
  async ({ from, to, now }) => {
    vi.stubEnv("TZ", from);
    const retained = await import("./host/automation-presentation.js");
    const due = "2027-01-10T06:00:00.000Z";
    const read = (tab: typeof retained, iso: string) => ({
      when: tab.formatMoment(iso, Date.parse(now), true),
      next: tab.formatNextRun(iso, Date.parse(now)),
      title: tab.formatFullMoment(iso),
    });
    const before = read(retained, due);

    vi.stubEnv("TZ", to);
    vi.resetModules();
    const fresh = await import("./host/automation-presentation.js");
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(to);
    const local = read(fresh, due);
    expect(local.next.time).not.toBe(before.next.time);
    expect(local.when).toBe(`today, ${local.next.time}`);
    expect(local.next.day).toBe(to === "America/New_York" ? "in 1 h" : "in 2 h");
    // At this UTC hour the two cities fall on different calendar days.
    for (const days of [0, 3, 8, 365]) {
      const iso = new Date(Date.parse(due) + days * 86_400_000).toISOString();
      expect(read(retained, iso)).toEqual(read(fresh, iso));
    }
  },
);

it.each(trips)("uses $to when a first task is chosen after leaving $from", async ({ from, to }) => {
  vi.stubEnv("TZ", from);
  const { cloudFirstStarters: retained } = await import("./computers/cloud-first-minutes.js");
  const follow = retained[0]!;
  const project = retained[1]!.text;
  const draft = follow.text;
  vi.stubEnv("TZ", to);
  vi.resetModules();
  const { cloudFirstStarters: fresh } = await import("./computers/cloud-first-minutes.js");
  const city = to === "America/New_York" ? "New York" : "Los Angeles";
  expect(fresh[0]!.text).toContain(`every morning at 7 (${city} time)`);
  expect(draft).not.toBe(fresh[0]!.text);
  expect(retained[1]!.text).toBe(project);
  expect(follow.text).toBe(fresh[0]!.text);
});

it.each(trips)("names the original weekly time zone after $from → $to", async ({ from, to }) => {
  vi.stubEnv("TZ", from);
  const retained = await import("./host/automation-presentation.js");
  const weekly = { kind: "cron", expression: "0 8 * * 1", timezone: from } as const;
  const atHome = retained.describeRepeating(weekly);
  vi.stubEnv("TZ", to);
  vi.resetModules();
  const fresh = await import("./host/automation-presentation.js");
  const away = fresh.describeRepeating(weekly);
  expect(away).toContain(`${atHome} (`);
  expect(retained.describeRepeating(weekly)).toBe(away);
  const local = { ...weekly, timezone: to };
  expect(retained.describeRepeating(local)).toBe(atHome);
});
