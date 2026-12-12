import type { PhoneLayout } from "@opensteer/protocol";
import { expect, it } from "vitest";
import {
  behind,
  served,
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
  layout: null as PhoneLayout | null,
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

it("serves a phone layout of a version this Home reads, whatever Opensteer took it", () => {
  const layout: PhoneLayout = { version: 2, sidebar: { plugin: "app_x", tool: "sidebar" } };
  const phone = { ...build, platform: "mobile" as const, layout, epoch: 1, hostApiVersion: 1 };
  expect(served(phone, release)).toBe(true);
  expect(served({ ...phone, layout: { ...layout, version: 3 } }, release)).toBe(false);
  // A layout of the first version, published before this Home read only the second, is kept and
  // not served.
  const first = {
    version: 1,
    sidebar: [{ id: "t3", title: "T3 Code", rows: { plugin: "app_x", tool: "listThreads" } }],
  };
  expect(served({ ...phone, layout: first }, release)).toBe(false);
  expect(served({ ...phone, layout: null }, release)).toBe(false);
});

it("preserves the owner request and requires a copy and approval", () => {
  const text = updateTaskMessage({
    build: { ...build, review: { replaces: null, customRevision: "f".repeat(40) } },
    release,
    request: "Keep my inbox",
  });
  expect(text).toContain("Keep my inbox");
  expect(text).toContain("f".repeat(40));
  expect(text).toContain("separate copy");
  expect(text).toContain("activate: false");
  expect(text).toContain("ask_person");
  expect(text).toContain("Never activate");
  expect(updateTaskTitle).toBe("Update the web interface");
  expect(
    updateTaskMessage({ build: { ...build, epoch: 1, review: null }, release, request: null }),
  ).toContain("Standard is active");
});
