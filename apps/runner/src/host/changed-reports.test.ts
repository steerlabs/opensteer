import { expect, it } from "vitest";
import { ChangedReports } from "./changed-reports.js";

it("reports a change at once, the same again once a minute, and what failed anew", async () => {
  let now = 0;
  const sent: string[] = [];
  let fails = false;
  const reports = new ChangedReports(() => now);
  const report = (part: string, value: object) =>
    reports.send(part, value, async () => {
      if (fails) throw new Error("The connection ended");
      sent.push(`${part} ${JSON.stringify(value)}`);
    });
  await report("settings", { naming: "a" });
  await report("skills", { naming: "a" });
  // A hundred starts in one second read the same settings and skills.
  for (let start = 0; start < 100; start++) await report("settings", { naming: "a" });
  expect(sent).toEqual(['settings {"naming":"a"}', 'skills {"naming":"a"}']);
  await report("settings", { naming: "b" });
  await report("settings", { naming: "a" });
  expect(sent.slice(2)).toEqual(['settings {"naming":"b"}', 'settings {"naming":"a"}']);
  now += 60_000;
  await report("settings", { naming: "a" });
  expect(sent).toHaveLength(5);
  fails = true;
  await expect(report("settings", { naming: "c" })).rejects.toThrow("The connection ended");
  fails = false;
  await report("settings", { naming: "c" });
  expect(sent.at(-1)).toBe('settings {"naming":"c"}');
});
