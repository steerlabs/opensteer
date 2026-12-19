import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AmbientCredentialWatcher, type AmbientWatchEventKind } from "./credential-watcher.js";

const cleanups: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AmbientCredentialWatcher", () => {
  it("notifies when an ambient credential file changes and debounces bursts", async () => {
    const home = await mkdtemp(join(tmpdir(), "opensteer-cred-watch-"));
    cleanups.push(home);
    const fxDir = join(home, ".fx");
    await mkdir(fxDir, { recursive: true });

    const seen: { driverKind: string; kind: AmbientWatchEventKind }[] = [];
    const watcher = new AmbientCredentialWatcher({
      debounceMs: 50,
      environment: { HOME: home },
      homeDirectory: home,
      onChanged: (driverKind, kind) => seen.push({ driverKind, kind }),
    });

    try {
      await writeFile(join(fxDir, "auth.json"), '{"token":"1"}');
      await writeFile(join(fxDir, "auth.json"), '{"token":"2"}');
      await vi.waitFor(
        () => {
          expect(seen.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 2_000 },
      );
      expect(seen.every((entry) => entry.driverKind === "fx" && entry.kind === "credential")).toBe(
        true,
      );
    } finally {
      watcher.close();
    }
  });

  it("discovers newly created install and credential directories on a clean computer without restart", async () => {
    const home = await mkdtemp(join(tmpdir(), "opensteer-clean-first-install-"));
    cleanups.push(home);

    // Start with NO ~/.fx or ~/.fx/bin directory at all.
    const seen: { driverKind: string; kind: AmbientWatchEventKind }[] = [];
    const watcher = new AmbientCredentialWatcher({
      debounceMs: 40,
      environment: { HOME: home },
      homeDirectory: home,
      onChanged: (driverKind, kind) => seen.push({ driverKind, kind }),
    });

    try {
      // Step 1: external installer creates ~/.fx/bin and drops the fx binary there.
      const fxBinDir = join(home, ".fx", "bin");
      await mkdir(fxBinDir, { recursive: true });
      await writeFile(join(fxBinDir, "fx"), "#!/bin/sh\necho fx\n", { mode: 0o755 });
      await vi.waitFor(
        () => {
          expect(seen.some((entry) => entry.driverKind === "fx")).toBe(true);
        },
        { timeout: 2_500 },
      );

      // Step 2: user runs `fx login`, writing ~/.fx/auth.json after direct watchers promoted.
      seen.length = 0;
      await writeFile(join(home, ".fx", "auth.json"), '{"token":"live"}');
      await vi.waitFor(
        () => {
          expect(
            seen.some((entry) => entry.driverKind === "fx" && entry.kind === "credential"),
          ).toBe(true);
        },
        { timeout: 2_500 },
      );
    } finally {
      watcher.close();
    }
  });
});
