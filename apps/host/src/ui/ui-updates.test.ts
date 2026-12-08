import { expect, it } from "vitest";
import {
  behind,
  served,
  updateCause,
  updateTaskMessage,
  updateTaskTitle,
  type UiRelease,
} from "./ui-updates.js";

const release: UiRelease = {
  hostApiVersion: 80,
  minimumHostApiVersion: 78,
  interfaceEpoch: 2,
  sourceRevision: "a".repeat(40),
};
const build = {
  buildId: "b".repeat(64),
  platform: "web" as "web" | "mobile",
  epoch: 2,
  hostApiVersion: 79,
  sourceRevision: "c".repeat(40) as string | null,
  runtimeVersions: null as { ios?: string; android?: string } | null,
};

it("serves a build of the Home's interface epoch that meets its Host API minimum", () => {
  expect(served(build, release)).toBe(true);
  // An ordinary release, whatever its wire changes, serves it still.
  expect(served(build, { ...release, hostApiVersion: 95 })).toBe(true);
  expect(served({ ...build, epoch: 1 }, release)).toBe(false);
  expect(served({ ...build, hostApiVersion: 77 }, release)).toBe(false);
  // Nor one made from a later Opensteer than the Home.
  expect(served({ ...build, hostApiVersion: 80 }, release)).toBe(true);
  expect(served({ ...build, hostApiVersion: 81 }, release)).toBe(false);
});

it("calls a build behind when it was made from another source revision than the Home's, or either is unknown", () => {
  expect(behind(build, release)).toBe(true);
  expect(behind({ sourceRevision: release.sourceRevision }, release)).toBe(false);
  expect(behind({ sourceRevision: null }, release)).toBe(true);
  expect(behind(build, { ...release, sourceRevision: null })).toBe(true);
  expect(behind({ sourceRevision: null }, { ...release, sourceRevision: null })).toBe(true);
});

it("reads the cause of an update from state alone", () => {
  expect(updateCause(build, release, {})).toBeNull();
  expect(updateCause({ ...build, epoch: 1 }, release, {})).toEqual({ kind: "epoch", epoch: 2 });
  expect(updateCause({ ...build, hostApiVersion: 77 }, release, {})).toEqual({
    kind: "minimum",
    minimumHostApiVersion: 78,
  });
  // The epoch is checked first: one big update, not two.
  expect(updateCause({ ...build, epoch: 1, hostApiVersion: 77 }, release, {})).toEqual({
    kind: "epoch",
    epoch: 2,
  });

  // On the phone, the runtime each OS's phones reported most recently, against the build's.
  const phone = { ...build, platform: "mobile" as const, runtimeVersions: { ios: "rt-1" } };
  const seen = (...versions: string[]) =>
    versions.map((runtimeVersion, index) => ({
      runtimeVersion,
      seenAt: new Date(Date.UTC(2026, 11, 7, 10, 0, 59 - index)).toISOString(),
    }));
  expect(updateCause(phone, release, {})).toBeNull();
  expect(updateCause(phone, release, { ios: seen("rt-1", "rt-2") })).toBeNull();
  expect(updateCause(phone, release, { ios: seen("rt-2", "rt-1") })).toEqual({
    kind: "runtime",
    platform: "ios",
    runtimeVersion: "rt-2",
  });
  // An OS the build was not made for is no cause.
  expect(updateCause(phone, release, { android: seen("rt-a") })).toBeNull();
  // Nor is a runtime on the web.
  expect(updateCause({ ...phone, platform: "web" }, release, { ios: seen("rt-2") })).toBeNull();
});

it("tells the update task why it started, what the person has meanwhile, where the source is, and to ask when stuck", () => {
  const web = updateTaskMessage({
    platform: "web",
    cause: { kind: "epoch", epoch: 2 },
    build: { ...build, epoch: 1 },
    release,
  });
  expect(updateTaskTitle("web")).toBe("Update the web interface");
  expect(web).toContain("no longer serves interfaces made before it");
  expect(web).toContain("the person has the standard interface");
  expect(web).toContain(
    `${build.buildId}, made from source revision ${"c".repeat(40)} (Opensteer API 79).`,
  );
  expect(web).toContain(`This Home: source revision ${"a".repeat(40)}, Opensteer API 80.`);
  expect(web).toContain("ui/opensteer in Agent home, branch custom;");
  expect(web).toContain("references/customize.md");
  expect(web).toContain("from this task or a task you delegate to");
  expect(web).toContain(
    "When you cannot finish (you cannot find the source, or the build does not pass) or a choice is the person's (a conflict in a screen they customized), ask them with ask_person",
  );

  const minimum = updateTaskMessage({
    platform: "web",
    cause: { kind: "minimum", minimumHostApiVersion: 78 },
    build: { ...build, hostApiVersion: 77 },
    release,
  });
  expect(minimum).toContain("no longer serves interfaces made for Opensteer API before 78");

  const phone = updateTaskMessage({
    platform: "mobile",
    cause: { kind: "runtime", platform: "ios", runtimeVersion: "rt-2" },
    build: { ...build, runtimeVersions: { ios: "rt-1" }, sourceRevision: null },
    release: { ...release, sourceRevision: null },
  });
  expect(updateTaskTitle("mobile")).toBe("Update the phone interface");
  expect(phone).toContain("ios runtime rt-2");
  expect(phone).toContain("usually ios rt-2");
  expect(phone).toContain(
    "made from source revision unknown (Opensteer API 79, runtime versions ios rt-1)",
  );
  expect(phone).toContain("The current build stays in use until you publish the new one.");
  expect(phone).toContain('read opensteer_state with area "ui"');
  expect(phone).toContain("branch custom-mobile;");
  expect(phone).toContain("references/customize-mobile.md");

  const asked = updateTaskMessage({ platform: "web", cause: null, build, release });
  expect(asked).toContain("because an update was asked for");
});
