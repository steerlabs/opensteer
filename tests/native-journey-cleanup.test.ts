import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const fixtures = "apps/desktop/native/computer-use/Tests/Fixtures";

it.each([
  "WindowGroupJourney/Journey.swift",
  "SafariFrontJourney/Journey.swift",
  "SafariFrontJourney/Chip.swift",
])("asks for a new instance for every launch that %s owns", (file) => {
  const source = readFileSync(fixtures + "/" + file, "utf8");
  const launches = [
    ...source.matchAll(
      /NSWorkspace\.shared\.open(?:Application)?\([\s\S]*?configuration: (\w+)\)/gu,
    ),
  ];
  expect(launches.length).toBeGreaterThan(0);
  for (const launch of launches) {
    const before = source.slice(0, launch.index);
    const config = before.slice(before.lastIndexOf("NSWorkspace.OpenConfiguration()"));
    expect(config).toContain(launch[1] + ".createsNewApplicationInstance = true");
  }
});
