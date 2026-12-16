import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPrivateJsonFile, workerEligibility } from "./worker-sign-in.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function tempDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "worker-sign-in-"));
  directories.push(directory);
  return directory;
}

describe("readPrivateJsonFile", () => {
  it("returns ok for valid private JSON and missing for absent files", async () => {
    const directory = await tempDirectory();
    const file = join(directory, "auth.json");
    expect(await readPrivateJsonFile(file, 4096)).toEqual({ state: "missing" });
    await writeFile(file, JSON.stringify({ token: "ok" }), { mode: 0o600 });
    expect(await readPrivateJsonFile(file, 4096)).toEqual({ state: "ok", value: { token: "ok" } });
  });

  it("retries truncated JSON until rewritten and gives up after retry pauses", async () => {
    const directory = await tempDirectory();
    const file = join(directory, "auth.json");
    await writeFile(file, "{", { mode: 0o600 });
    const pauses: number[] = [];
    const wait = vi.fn(async (ms: number) => {
      pauses.push(ms);
      if (pauses.length === 2) {
        await writeFile(file, JSON.stringify({ renewed: true }), { mode: 0o600 });
      }
    });
    expect(await readPrivateJsonFile(file, 4096, wait)).toEqual({
      state: "ok",
      value: { renewed: true },
    });
    expect(pauses).toEqual([50, 150]);

    await writeFile(file, "{", { mode: 0o600 });
    const allPauses: number[] = [];
    expect(
      await readPrivateJsonFile(file, 4096, async (ms) => {
        allPauses.push(ms);
      }),
    ).toEqual({ state: "unreadable" });
    expect(allPauses).toEqual([50, 150, 400]);
  });

  it("treats world-readable and oversized files as unreadable", async () => {
    const directory = await tempDirectory();
    const file = join(directory, "auth.json");
    await writeFile(file, JSON.stringify({ token: "exposed" }), { mode: 0o600 });
    await chmod(file, 0o644);
    expect(await readPrivateJsonFile(file, 4096, async () => undefined)).toEqual({
      state: "unreadable",
    });

    const large = join(directory, "large.json");
    await writeFile(large, JSON.stringify({ pad: "x".repeat(256) }), { mode: 0o600 });
    const pauses: number[] = [];
    expect(
      await readPrivateJsonFile(large, 64, async (ms) => {
        pauses.push(ms);
      }),
    ).toEqual({ state: "unreadable" });
    expect(pauses).toEqual([50, 150, 400]);
  });
});

describe("workerEligibility", () => {
  it("allows API keys, cloud identities, and explicitly opted-in subscriptions", () => {
    expect(workerEligibility("api-key")).toEqual({ allowed: true });
    expect(workerEligibility("cloud-identity")).toEqual({ allowed: true });
    expect(workerEligibility("subscription")).toMatchObject({ allowed: false });
    expect(workerEligibility("subscription", { subscription: true })).toEqual({ allowed: true });
  });
});
