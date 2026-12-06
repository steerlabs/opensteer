import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppArchive } from "@opensteer/shared/appArchive";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HostedArtifactStore } from "./hosted-artifacts.js";

let directory: string;
let now: number;
let store: HostedArtifactStore;
const hour = 60 * 60 * 1_000;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "hosted-artifacts-"));
  now = Date.parse("2026-12-01T00:00:00Z");
  store = new HostedArtifactStore({ directory, graceMs: hour, now: () => now });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function archive(text: string) {
  return createAppArchive([{ path: "index.html", content: new TextEncoder().encode(text) }]);
}

it("keeps the exact archive by digest, so a source edit after publish changes nothing kept", async () => {
  const first = archive("<h1>v1</h1>");
  const digest = await store.put(first.archive);
  expect(digest).toBe(first.sha256);
  expect(await store.put(first.archive)).toBe(digest);

  const edited = archive("<h1>edited</h1>");
  const editedDigest = await store.put(edited.archive);
  expect(editedDigest).not.toBe(digest);
  expect(Buffer.from((await store.get(digest))!)).toEqual(Buffer.from(first.archive));
  expect(await store.get("f".repeat(64))).toBeNull();
  expect(await store.get("../outside")).toBeNull();
});

it("refuses a kept archive that no longer matches its digest", async () => {
  const first = archive("<h1>v1</h1>");
  const other = archive("<h1>other</h1>");
  const digest = await store.put(first.archive);
  await writeFile(join(directory, `${digest}.tar.gz`), other.archive);
  await expect(store.get(digest)).rejects.toThrow("no longer matches its digest");
});

it("sweeps only unreferenced archives past their grace, and keeping one again restarts it", async () => {
  const live = await store.put(archive("live").archive);
  const old = await store.put(archive("old").archive);
  const young = archive("young").archive;
  await writeFile(join(directory, ".stale.partial"), "x");
  const past = new Date(now - 2 * hour);
  await utimes(join(directory, ".stale.partial"), past, past);
  await writeFile(join(directory, "unrelated.txt"), "x");
  await utimes(join(directory, "unrelated.txt"), past, past);

  now += 2 * hour;
  const youngDigest = await store.put(young);
  // Kept again just before a sweep: its grace restarts.
  const again = await store.put(archive("old").archive);
  expect(again).toBe(old);
  expect(await store.sweep(async () => new Set([live]))).toEqual([]);

  now += 2 * hour;
  expect((await store.sweep(async () => new Set([live]))).sort()).toEqual(
    [old, youngDigest].sort(),
  );
  expect((await readdir(directory)).sort()).toEqual([`${live}.tar.gz`, "unrelated.txt"].sort());
  expect(await store.get(live)).not.toBeNull();
});

it("sweeps nothing when nothing has been kept", async () => {
  const empty = new HostedArtifactStore({ directory: join(directory, "missing") });
  expect(await empty.sweep(async () => new Set())).toEqual([]);
});
