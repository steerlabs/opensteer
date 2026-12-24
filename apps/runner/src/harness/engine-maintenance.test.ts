import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutomaticEngineUpdates, verifyEngineUpdate } from "./engine-maintenance.js";

const day = 24 * 60 * 60 * 1000;
function installation(version = "2.0.0", key = "npm:codex") {
  return {
    plan: {
      installationKey: key,
      executable: "npm",
      args: ["install", "--global", "codex@" + version],
      environment: {},
      serializationKey: "npm",
      targetVersion: version,
    },
    descriptor: { scope: "all", version: "1.0.0", latestVersion: version, update: "available" },
  } as const;
}

describe("automatic CLI updates", () => {
  let directory: string;
  let updates: AutomaticEngineUpdates;
  const current = installation();
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "engine-maintenance-"));
    updates = new AutomaticEngineUpdates(directory);
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  });
  it("is off until the person turns it on, and then covers every pinnable installation across restarts", async () => {
    expect(await updates.inspect(current, true)).toEqual({ enabled: false, due: false });
    await updates.setEnabled(true);
    updates = new AutomaticEngineUpdates(directory);
    expect(await updates.inspect(installation("2.0.0", "other"))).toEqual({
      enabled: true,
      due: false,
    });
    expect(await updates.inspect(current)).toEqual({ enabled: true, due: false });
    vi.setSystemTime(Date.now() + day - 1);
    expect(await updates.inspect(current)).toEqual({ enabled: true, due: false });
    vi.setSystemTime(Date.now() + 1);
    expect(await updates.inspect(current)).toEqual({ enabled: true, due: true });
    await updates.setEnabled(false);
    expect(await updates.inspect(current, true)).toEqual({ enabled: false, due: false });
  });
  it("is on from the beginning where the computer says so, until the person turns it off for good", async () => {
    updates = new AutomaticEngineUpdates(directory, true);
    expect(await updates.inspect(current)).toEqual({ enabled: true, due: false });
    expect(updates.current).toBe(true);
    await updates.setEnabled(false);
    updates = new AutomaticEngineUpdates(directory, true);
    expect(await updates.inspect(current)).toEqual({ enabled: false, due: false });
    // What the person chose can't be read any more: never decide for them.
    await writeFile(join(directory, "engine-updates.json"), "{ not json");
    updates = new AutomaticEngineUpdates(directory, true);
    expect((await updates.inspect(current)).enabled).toBe(false);
  });
  it("starts each engine's wait again when the preference changes, but not when it is resent", async () => {
    await updates.setEnabled(true);
    await updates.inspect(current);
    vi.setSystemTime(Date.now() + day);
    await updates.setEnabled(true);
    expect((await updates.inspect(current)).due).toBe(true);
    await updates.setEnabled(false);
    await updates.setEnabled(true);
    expect((await updates.inspect(current)).due).toBe(false);
    vi.setSystemTime(Date.now() + day);
    expect((await updates.inspect(current)).due).toBe(true);
  });
  it("ignores an unreadable preference rather than turning updates on", async () => {
    await writeFile(join(directory, "engine-updates.json"), "{ not json");
    expect(await updates.inspect(current)).toEqual({ enabled: false, due: false });
  });
  it("requires the same exact version for a day and retries at most once the next day", async () => {
    await updates.setEnabled(true);
    await updates.inspect(current);
    vi.setSystemTime(Date.now() + day);
    const newer = installation("2.0.1");
    expect((await updates.inspect(newer, true)).due).toBe(false);
    vi.setSystemTime(Date.now() + day);
    const results = await Promise.all([updates.inspect(newer, true), updates.inspect(newer, true)]);
    expect(results.map((r) => r.due)).toEqual([true, false]);
    vi.setSystemTime(Date.now() + day);
    expect((await updates.inspect(newer, true)).due).toBe(true);
    vi.setSystemTime(Date.now() + day);
    expect((await updates.inspect(newer, true)).due).toBe(false);
  });
  it("never installs without a verified target or loses the wait and retry history while offline", async () => {
    const { targetVersion, ...plan } = current.plan;
    const offline = {
      descriptor: { ...current.descriptor, latestVersion: null, update: "unknown" },
      plan,
    } as const;
    await updates.setEnabled(true);
    await updates.inspect(current);
    vi.setSystemTime(Date.now() + day);
    expect((await updates.inspect(offline, true)).due).toBe(false);
    expect((await updates.inspect(installation(targetVersion), true)).due).toBe(true);
    vi.setSystemTime(Date.now() + day);
    expect((await updates.inspect(current, true)).due).toBe(true);
    await updates.inspect(offline);
    vi.setSystemTime(Date.now() + day);
    expect((await updates.inspect(current, true)).due).toBe(false);
    vi.setSystemTime(Date.now() + day);
    expect((await updates.inspect(current, true)).due).toBe(false);
  });
  it("clears a withdrawn candidate and leaves unpinnable or manual installers out", async () => {
    await updates.setEnabled(true);
    await updates.inspect(current);
    vi.setSystemTime(Date.now() + day);
    expect(
      (
        await updates.inspect({
          ...current,
          descriptor: { ...current.descriptor, update: "current" },
        })
      ).due,
    ).toBe(false);
    expect((await updates.inspect(current, true)).due).toBe(false);
    const manual = { descriptor: current.descriptor };
    expect(await updates.inspect(manual, true)).toEqual({ enabled: undefined, due: false });
  });
});

it("verifies the installed version even after an updater exits zero", () => {
  const { plan, descriptor } = installation();
  const verify = (version: string) =>
    verifyEngineUpdate(descriptor, plan, { ...descriptor, version, update: "current" });
  expect(() => verifyEngineUpdate(descriptor, plan, undefined)).toThrow("could not be found");
  expect(() => verify("1.0.0")).toThrow("still at");
  expect(() => verify("0.9.0")).toThrow("expected");
  expect(() => verify("2.0.1")).toThrow("expected");
  expect(verify("2.0.0").version).toBe("2.0.0");
});

it("keeps a vendor check neutral when the CLI has no advertised target and stays unchanged", () => {
  const { descriptor } = installation();
  const vendor = { ...descriptor, update: "unknown", latestVersion: null } as const;
  const plan = { executable: "cli", args: ["update"], environment: {}, serializationKey: "cli" };
  expect(verifyEngineUpdate(vendor, plan, vendor)).toMatchObject({
    update: "unknown",
    detail: "The installer left version 1.0.0 unchanged.",
  });
  expect(() => verifyEngineUpdate(vendor, plan, descriptor)).toThrow("still at");
});
