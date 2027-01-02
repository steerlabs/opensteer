import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import { describe, expect, it } from "vitest";
import { linuxSettings, readLinuxForm } from "./portal-linux-settings.js";

const id = "cc_00000000-0000-4000-8000-000000000001";
const size = (memoryGiB: number, processors: number, usdPerHour: number) => ({
  memoryGiB,
  processors,
  usdPerHour,
});
const [small, ordinary, large] = [size(16, 4, 0.26), size(32, 8, 0.43), size(64, 16, 0.79)];
const workspace: LinuxWorkspace = {
  state: "running",
  revision: 7,
  alwaysOn: false,
  keys: [],
  workerLimit: 32,
  activeWorkers: 0,
  workers: [],
  workerAccess: { revision: 3, limit: 32 },
  workersTodayUsd: 0.4,
  workerDayUsd: 10,
  size: { now: small, big: ordinary, larger: large, mayGrowBig: false },
};
const settings = (
  fields: Partial<LinuxWorkspace> = {},
  summary: "given" | "personal" | "linux" = "personal",
) =>
  linuxSettings({
    id,
    path: "/cloud-computer/workspace",
    workspace: { ...workspace, ...fields },
    summary,
  });

/** What each form of the page posts, as the server then reads it. */
const requests = (html: string, picked?: string) =>
  [...html.matchAll(/<form method="post" action="([^"]+)">(.*?)<\/form>/gsu)].map(
    ([, path, form]) => {
      expect(path).toBe("/cloud-computer/workspace");
      const fields = [...form!.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/gu)].map(
        ([, name, value]) => [name, value],
      );
      const chosen = picked ?? /value="(\d+)" selected/u.exec(form!)?.[1];
      const select = /<select name="([^"]+)"/u.exec(form!)?.[1];
      const read = readLinuxForm(
        Object.fromEntries(select ? [...fields, [select, chosen]] : fields),
      );
      expect(read).toMatchObject({ id, power: false, request: { revision: 7 } });
      return read.request.change;
    },
  );

describe("size and extra computers on the website", () => {
  it("shows the size, its price and the limit a day, and asks for what the apps ask for", () => {
    const html = settings();
    expect(html).toContain("16 GB, 4 processors");
    expect(html).toContain("It costs about $0.26 an hour while it runs.");
    expect(html).toContain("$0.40 of $10 today");
    expect(html).toContain('<option value="10" selected>$10</option>');
    expect(html).not.toContain("Restart now");
    expect(requests(html, "20")).toEqual([
      { kind: "growth", big: true },
      { kind: "stop-workers", accessRevision: 3 },
      { kind: "worker-day", usd: 20 },
    ]);
  });

  it("explains the daily limit beside the permitted amounts or the switch", () => {
    const limited = { workerDayMostUsd: 10 };
    const html = settings(limited);
    expect(html).toContain("At the limit no new extra computer starts");
    expect(html).toContain('<option value="10" selected>');
    expect(html).not.toContain('<option value="20"');
    const given = settings(limited, "given");
    expect(given).toContain("There is a daily limit.");
    expect(given).not.toMatch(/At most a day|\$|<select/u);
    expect(settings()).toContain("At the limit nothing stops.");
  });

  it("shows a pending update beside the existing restart choice without adding a form", () => {
    const pending = { restartNeeded: true as const };
    const notice = "An update needs a restart.";
    const same = settings(pending);
    expect(same).toContain(notice);
    expect(same).not.toContain("Restart now");
    expect(requests(same)).toEqual(requests(settings()));
    const size = { ...workspace.size!, next: ordinary };
    const next = settings({ size, ...pending }, "given");
    expect(next.split(notice)).toHaveLength(2);
    expect(next.indexOf(notice)).toBeLessThan(next.indexOf("Restart now"));
    expect(requests(next)).toEqual(requests(settings({ size }, "given")));
    expect(settings({ size })).not.toContain(notice);
    expect(settings({ size, ...pending, state: "stopped" })).not.toContain(notice);
    const continuous = settings({ ...pending, alwaysOn: true });
    expect(continuous).toContain(notice);
    expect(continuous).not.toContain("idle");
  });

  it("offers growth only with a larger size or an existing choice to turn off", () => {
    const limited = settings({ size: { now: small, mayGrowBig: false } }, "given");
    expect(limited).toContain("16 GB, 4 processors");
    expect(limited).not.toContain("May grow big");
    expect(requests(limited)).not.toContainEqual({ kind: "growth", big: true });
    expect(requests(settings({ size: { now: small, mayGrowBig: true } }))).toContainEqual({
      kind: "growth",
      big: false,
    });
    expect(requests(settings({}, "given"))).toContainEqual({ kind: "growth", big: true });
  });

  it("says what a restart ends before its button, and offers to stay as it is", () => {
    const html = settings({
      size: { now: small, next: ordinary, big: ordinary, larger: large, mayGrowBig: true },
    });
    const confirm =
      /<details class="confirm"><summary[^>]*>Restart now<\/summary>(.*?)<\/details>/su;
    const [, inside] = confirm.exec(html)!;
    expect(inside).toContain("32 GB, 8 processors, about $0.43 an hour");
    expect(inside).toContain("Tasks at work go on by themselves afterwards, and programs do not.");
    expect(inside).not.toContain("Files stay.");
    expect(requests(inside!)).toEqual([{ kind: "resize" }]);
    expect(requests(html.replace(confirm, "")).slice(0, 2)).toEqual([
      { kind: "keep-size" },
      { kind: "growth", big: false },
    ]);
    // Nothing runs that a restart could end, and its next start brings the size anyway.
    const stopped = settings({
      state: "stopped",
      size: { now: small, next: ordinary, big: ordinary, mayGrowBig: false },
    });
    expect(stopped).not.toContain("Restart now");
  });

  it("turns extra computers on at once, and off only after saying what is lost", () => {
    expect(
      requests(settings({ size: undefined, workerAccess: { revision: 4, limit: 0 } })),
    ).toEqual([{ kind: "allow-workers", accessRevision: 4, limit: 32, durationHours: null }]);
    const working = settings({ size: undefined, activeWorkers: 1 });
    expect(working).toMatch(
      /<details class="confirm"><summary[^>]*>Turn off extra computers<\/summary>\s*<p class="lead">The commands running there now stop\./u,
    );
    expect(requests(working)).toEqual([
      { kind: "worker-day", usd: 10 },
      { kind: "stop-workers", accessRevision: 3 },
    ]);
  });

  it("names no price for a computer that was given, and nothing where the Account says nothing", () => {
    expect(settings({}, "given")).not.toContain("$");
    expect(settings({ size: undefined, workerLimit: 0, workerAccess: undefined })).toBe("");
  });

  it("reads no change that its forms do not offer", () => {
    const form = { id, revision: "7" };
    for (const invalid of [
      { ...form, action: "worker-day", usd: "0" },
      { ...form, action: "worker-day", usd: "1001" },
      { ...form, action: "worker-day", usd: "10.5" },
      { ...form, action: "worker-day" },
      { ...form, action: "allow-workers", accessRevision: "3", limit: "65" },
      { ...form, action: "allow-workers", limit: "32" },
      { ...form, action: "stop-workers" },
      { ...form, action: "resize", usd: "10" },
      { ...form, action: "availability" },
      { ...form, action: "authorize", publicKey: "unused" },
      { id, action: "resize" },
    ])
      expect(() => readLinuxForm(invalid), JSON.stringify(invalid)).toThrow();
  });

  it("shows plan hours, size, and sandboxes in the person's time zone without dollars or dead controls", () => {
    const html = settings({
      size: undefined,
      activeWorkers: 1,
      plan: {
        size: {
          now: { memoryGiB: 8, processors: 2 },
          next: { memoryGiB: 16, processors: 4 },
        },
        diskGb: 50,
        nextDiskGb: 125,
        timeZone: "America/New_York",
        sandbox: {
          usedCpuSeconds: 172_800,
          included: 864_000,
          resetsAt: "2027-01-07T18:00:00.000Z",
        },
        alone: {
          usedSeconds: 43_200,
          included: 540_000,
          resetsAt: "2027-02-01T00:00:00.000Z",
          awakeSeconds: 90_000,
        },
        sandboxes: [
          { name: "tests", state: "running", cpus: 4, memoryGiB: 16, purpose: "run unit tests" },
          { name: "bench", state: "resting", cpus: 8, memoryGiB: 32 },
        ],
      },
    });
    expect(html).toContain("Main computer and sandboxes");
    expect(html).toContain("8 GB, 2 processors, 50 GB disk");
    expect(html).toContain(
      "Changes to 16 GB, 4 processors and a 125 GB disk after you shut it down and start it again.",
    );
    expect(html).toContain("Restart now");
    expect(html).toContain("On by itself: 12 of 150 hours this month");
    expect(html).toContain(
      "For your own programs, like a website or a bot, that should go on when nobody’s there. New hours from January 31, 7 PM.",
    );
    expect(html).toContain("Sandboxes");
    expect(html).toContain(
      "12 of 60 hours of a 4-processor sandbox used this week. Resets Thursday, January 7, 1 PM.",
    );
    expect(html).toContain("Your sandboxes");
    expect(html).toContain("tests");
    expect(html).toContain("run unit tests");
    expect(html).toContain("Turn off sandboxes");
    expect(html).not.toContain("$");
    expect(html).not.toContain("UTC");
    expect(html).not.toContain("Stay small");
    expect(html).not.toContain("Stay big");
    expect(html).not.toContain("May grow big");
    expect(html).not.toContain("At most a day");
    expect(html).not.toContain("Extra computers");

    // Without a time zone, falls back to UTC and says so explicitly; missing plan.size renders cleanly with no size row.
    const utcHtml = settings({
      size: undefined,
      plan: {
        diskGb: 50,
        sandbox: { usedCpuSeconds: 0, included: 864_000, resetsAt: "2027-01-07T18:00:00.000Z" },
        alone: {
          usedSeconds: 0,
          included: 540_000,
          resetsAt: "2027-02-01T00:00:00.000Z",
          awakeSeconds: 0,
        },
      },
    });
    expect(utcHtml).toContain("Resets Thursday, January 7, 6 PM UTC.");
    expect(utcHtml).toContain("New hours from February 1, 12 AM UTC.");
    expect(utcHtml).not.toContain("Included in your plan.");
  });
});
