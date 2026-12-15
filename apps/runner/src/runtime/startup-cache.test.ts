import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunnerStartupCache } from "./startup-cache.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("RunnerStartupCache", () => {
  it("persists CLI versions, verified Node fingerprints, and macOS device forms across restarts", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-runner-startup-cache-"));
    temporaryDirectories.push(root);
    const fakeNode = join(root, "node");
    await writeFile(fakeNode, "node-v1", { mode: 0o755 });

    const first = await RunnerStartupCache.load(root);
    expect(first.isNodeFingerprintVerified(await first.executableFingerprint(fakeNode))).toBe(
      false,
    );
    expect(first.macDeviceForm("Mac15,9")).toBeUndefined();
    expect(first.get("claude\0key")).toBeUndefined();

    first.set("claude\0key", "2.1.100");
    await first.recordNodeVerified(fakeNode);
    first.recordMacDeviceForm("Mac15,9", "laptop");
    await first.flush();

    const reloaded = await RunnerStartupCache.load(root);
    expect(reloaded.get("claude\0key")).toBe("2.1.100");
    expect(reloaded.isNodeFingerprintVerified(await reloaded.executableFingerprint(fakeNode))).toBe(
      true,
    );
    expect(reloaded.macDeviceForm("Mac15,9")).toBe("laptop");
    expect(reloaded.macDeviceForm("Mac16,1")).toBeUndefined();

    // Modifying the binary invalidates its stat-keyed Node verification automatically.
    await writeFile(fakeNode, "node-v2-upgraded", { mode: 0o755 });
    expect(reloaded.isNodeFingerprintVerified(await reloaded.executableFingerprint(fakeNode))).toBe(
      false,
    );
  });

  it("falls back cleanly when the cache file is corrupt", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-runner-startup-cache-corrupt-"));
    temporaryDirectories.push(root);
    const first = await RunnerStartupCache.load(root);
    first.set("k", "1.0.0");
    await first.flush();
    await writeFile(join(root, "private", "startup-cache.v1.json"), "{not-valid-json");

    const recovered = await RunnerStartupCache.load(root);
    expect(recovered.get("k")).toBeUndefined();
  });

  it("refuses to record a Node verification when the binary changed between check and record", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-runner-startup-cache-toctou-"));
    temporaryDirectories.push(root);
    const fakeNode = join(root, "node");
    await writeFile(fakeNode, "node-v1", { mode: 0o755 });

    const cache = await RunnerStartupCache.load(root);
    const before = await cache.executableFingerprint(fakeNode);
    await writeFile(fakeNode, "node-v2-swapped-mid-verify", { mode: 0o755 });
    await cache.recordNodeVerified(fakeNode, before);
    expect(cache.isNodeFingerprintVerified(await cache.executableFingerprint(fakeNode))).toBe(
      false,
    );
  });

  it("refuses to certify an executable when the pre-verify fingerprint was undefined (M5)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-runner-startup-cache-missing-"));
    temporaryDirectories.push(root);
    const missingNode = join(root, "node-later");

    const cache = await RunnerStartupCache.load(root);
    const before = await cache.executableFingerprint(missingNode);
    expect(before).toBeUndefined();
    await writeFile(missingNode, "node-appeared-later", { mode: 0o755 });
    await cache.recordNodeVerified(missingNode, before);
    expect(cache.isNodeFingerprintVerified(await cache.executableFingerprint(missingNode))).toBe(
      false,
    );
  });
});
