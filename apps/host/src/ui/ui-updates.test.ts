import type { UiBuild } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { causeKey, servedFrom, updateTaskMessage, updateTaskTitle } from "./ui-updates.js";

const build: UiBuild = {
  buildId: "b".repeat(64),
  platform: "web",
  createdAt: "2026-12-01T10:00:00.000Z",
  hostApiVersion: 77,
  compatible: false,
  behind: true,
  fileCount: 3,
  sizeBytes: 1024,
  author: { kind: "person" },
};

it("names one cause per minimum and per phone runtime", () => {
  expect(causeKey({ kind: "minimum", minimum: 80 })).toBe("minimum:80");
  expect(causeKey({ kind: "runtime", platform: "ios", runtimeVersion: "rt-2" })).toBe(
    "runtime:ios:rt-2",
  );
  // A build is served from the higher of the two minimums.
  expect(servedFrom({ current: 81, minimumHost: 78, minimumUi: 80 })).toBe(80);
  expect(servedFrom({ current: 81, minimumHost: 81, minimumUi: 77 })).toBe(81);
});

it("tells the update task why it started, what the person has meanwhile, and where the source is", () => {
  const web = updateTaskMessage({
    platform: "web",
    cause: { kind: "minimum", minimum: 80 },
    build,
    served: false,
    sourceRevision: "a".repeat(40),
    hostApiVersion: 80,
  });
  expect(updateTaskTitle("web")).toBe("Update the web interface");
  expect(web).toContain("no longer serves interfaces made before Opensteer API 80");
  expect(web).toContain("the person has the standard interface");
  expect(web).toContain(`${build.buildId}, made for Opensteer API 77.`);
  expect(web).toContain(`source revision ${"a".repeat(40)}, Opensteer API 80.`);
  expect(web).toContain("ui/opensteer in Agent home, branch custom.");
  expect(web).toContain("references/customize.md");
  expect(web).toContain("ask_person");

  const phone = updateTaskMessage({
    platform: "mobile",
    cause: { kind: "runtime", platform: "ios", runtimeVersion: "rt-2" },
    build: { ...build, platform: "mobile", compatible: true, runtimeVersions: { ios: "rt-1" } },
    served: true,
    sourceRevision: null,
    hostApiVersion: 80,
  });
  expect(updateTaskTitle("mobile")).toBe("Update the phone interface");
  expect(phone).toContain("ios runtime rt-2");
  expect(phone).toContain("usually ios rt-2");
  expect(phone).toContain("runtime versions ios rt-1");
  expect(phone).toContain("The current build stays in use until you publish the new one.");
  expect(phone).toContain('read opensteer_state with area "ui"');
  expect(phone).toContain("branch custom-mobile.");
  expect(phone).toContain("references/customize-mobile.md");

  const asked = updateTaskMessage({
    platform: "web",
    cause: null,
    build: { ...build, compatible: true },
    served: true,
    sourceRevision: null,
    hostApiVersion: 80,
  });
  expect(asked).toContain("because an update was asked for");
});
