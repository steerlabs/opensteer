import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { PersonalRuntimeIdentity } from "../secrets/personal-deployment-store.js";
import {
  assertPersonalSnapshotReady,
  markPersonalStateConverted,
  pinnedSnapshotSourceVersion,
  snapshotDatabase,
} from "./personal-database-snapshot.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

function release(hostVersion: string): PersonalRuntimeIdentity {
  return {
    architecture: "arm64",
    hostVersion,
    manifestSha256: "a".repeat(64),
    operatingSystem: "darwin",
    postgresMajor: 17,
    postgresVersion: "17.5",
    runnerVersion: hostVersion,
  };
}

it("keeps the pinned pre-conversion copy past normal retention until the first healthy start", async () => {
  const deploymentRoot = await mkdtemp(path.join(tmpdir(), "opensteer-snapshot-"));
  roots.push(deploymentRoot);
  const dataDirectory = path.join(deploymentRoot, "postgres");
  await mkdir(dataDirectory);
  await writeFile(path.join(dataDirectory, "PG_VERSION"), "17\n");
  const take = (minute: number, from: string, pinned = false) =>
    snapshotDatabase({
      createdAt: new Date(Date.UTC(2026, 10, 18, 12, minute)),
      deploymentRoot,
      fromRelease: release(from),
      pinned,
      toRelease: release(`${from}-next`),
    });
  const pinned = await take(0, "0.1.700", true);
  for (let minute = 1; minute <= 4; minute++) await take(minute, `0.1.70${minute}`);
  const listed = () => readdir(path.join(deploymentRoot, "snapshots"));
  expect(await listed()).toContain(pinned);
  expect(await pinnedSnapshotSourceVersion(deploymentRoot)).toBe("0.1.700");
  // Even if a later pin were ever written, the pre-conversion one is named.
  await take(6, "0.1.799", true);
  expect(await pinnedSnapshotSourceVersion(deploymentRoot)).toBe("0.1.700");

  await markPersonalStateConverted(deploymentRoot);
  await take(5, "0.1.705");
  expect(await listed()).not.toContain(pinned);
  expect(await listed()).toHaveLength(3);
});

it("isolates both key stores from PostgreSQL snapshots and fences a restored copy before serving older grants", async () => {
  const deploymentRoot = await mkdtemp(path.join(tmpdir(), "opensteer-snapshot-"));
  roots.push(deploymentRoot);
  const postgres = path.join(deploymentRoot, "postgres");
  const host = path.join(deploymentRoot, "host");
  const keys = path.join(deploymentRoot, "credential-keys");
  await Promise.all([postgres, host, keys].map((directory) => mkdir(directory)));
  await Promise.all([
    writeFile(path.join(host, "credentials.key"), "legacy key"),
    writeFile(path.join(keys, "host-credential-key.v1.json"), "key envelope"),
    writeFile(path.join(postgres, "credentials.key"), "misplaced key"),
    writeFile(path.join(postgres, "PG_VERSION"), "17\n"),
    writeFile(
      path.join(postgres, "oauth-grant-fixture"),
      "encrypted active grant at snapshot time",
    ),
  ]);
  const name = await snapshotDatabase({
    createdAt: new Date("2026-12-03T12:00:00Z"),
    deploymentRoot,
    fromRelease: release("0.1.700"),
    toRelease: release("0.1.701"),
  });
  const snapshot = path.join(deploymentRoot, "snapshots", name);
  expect((await readdir(snapshot, { recursive: true })).sort()).toEqual([
    "postgres",
    path.join("postgres", "PG_VERSION"),
    path.join("postgres", "oauth-grant-fixture"),
    path.join("postgres", "opensteer-oauth-restore-required"),
    "snapshot.json",
  ]);
  await expect(assertPersonalSnapshotReady(postgres)).resolves.toBeUndefined();
  await rm(path.join(postgres, "oauth-grant-fixture")); // Revoked in the live Home after capture.
  await rename(postgres, `${postgres}.before-restore`);
  await cp(path.join(snapshot, "postgres"), postgres, { recursive: true });
  expect(await readFile(path.join(postgres, "oauth-grant-fixture"), "utf8")).toContain(
    "active grant",
  );
  await expect(assertPersonalSnapshotReady(postgres)).rejects.toThrow(/Complete OAuth recovery/u);
});
