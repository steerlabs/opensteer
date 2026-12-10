import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  readNotAppliedUpdate,
  recordUpdateInstall,
  recordUpdateInstallFailed,
  updateInstallGraceMs,
} from "./update-install-record.js";

let directory: string;
let file: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "update-install-record-"));
  file = path.join(directory, "update-install.json");
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const startedAt = 1_000_000;

it("reports an update that left this launch on the old version once the installer's grace is over", async () => {
  await recordUpdateInstall(file, { fromVersion: "0.1.841", targetVersion: "0.1.842", startedAt });
  // Still inside the grace: the installer may yet replace this app.
  expect(await readNotAppliedUpdate(file, "0.1.841", startedAt + 60_000)).toEqual({
    version: "0.1.842",
    pendingMs: updateInstallGraceMs - 60_000,
  });
  expect(await readNotAppliedUpdate(file, "0.1.841", startedAt + updateInstallGraceMs)).toEqual({
    version: "0.1.842",
    pendingMs: 0,
  });
  // It stays reported on later launches until an update installs.
  expect(await readNotAppliedUpdate(file, "0.1.841", startedAt + 2 * updateInstallGraceMs)).toEqual(
    { version: "0.1.842", pendingMs: 0 },
  );
});

it("reports a failed handoff at once, even one that failed before recording its start", async () => {
  recordUpdateInstallFailed(file, { fromVersion: "0.1.841", targetVersion: "0.1.842", startedAt });
  expect(await readNotAppliedUpdate(file, "0.1.841", startedAt + 1_000)).toEqual({
    version: "0.1.842",
    pendingMs: 0,
  });
});

it("forgets the record once the update installed, or when it is not one of ours", async () => {
  await recordUpdateInstall(file, { fromVersion: "0.1.841", targetVersion: "0.1.842", startedAt });
  expect(await readNotAppliedUpdate(file, "0.1.842", startedAt)).toBeNull();
  await expect(readFile(file, "utf8")).rejects.toThrow();

  await writeFile(file, "not json");
  expect(await readNotAppliedUpdate(file, "0.1.841", startedAt)).toBeNull();
  await expect(readFile(file, "utf8")).rejects.toThrow();
  expect(await readNotAppliedUpdate(file, "0.1.841", startedAt)).toBeNull();
});
