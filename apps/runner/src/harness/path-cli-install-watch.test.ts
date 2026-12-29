import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AmbientCredentialWatcher, type AmbientWatchEventKind } from "./credential-watcher.js";

const cleanups: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const dir = cleanups.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AmbientCredentialWatcher PATH installs", () => {
  it("notifies when an AI CLI is installed into or removed from a PATH directory while ignoring unrelated binaries", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-path-cli-watch-"));
    cleanups.push(root);
    const home = join(root, "home");
    const brewBin = join(root, "homebrew", "bin");
    const cellarBin = join(root, "homebrew", "Cellar", "grok", "bin");
    await Promise.all([
      mkdir(home, { recursive: true }),
      mkdir(brewBin, { recursive: true }),
      mkdir(cellarBin, { recursive: true }),
    ]);

    const seen: { driverKind: string; kind: AmbientWatchEventKind }[] = [];
    const watcher = new AmbientCredentialWatcher({
      debounceMs: 40,
      environment: {
        HOME: home,
        PATH: [brewBin, join(root, "missing-bin")].join(delimiter),
      },
      homeDirectory: home,
      onChanged: (driverKind, kind) => seen.push({ driverKind, kind }),
    });

    try {
      // Unrelated binaries installed in the same PATH directory must be ignored.
      await writeFile(join(brewBin, "jq"), "#!/bin/sh\necho jq\n", { mode: 0o755 });

      const grokBin = join(brewBin, "grok");
      if (process.platform === "win32") {
        await writeFile(join(brewBin, "grok.cmd"), "@echo off\r\n");
      } else {
        const realGrok = join(cellarBin, "grok");
        await writeFile(realGrok, "#!/bin/sh\necho grok\n", { mode: 0o755 });
        await symlink(realGrok, grokBin);
      }
      await vi.waitFor(
        () => {
          expect(seen).toContainEqual({ driverKind: "grok", kind: "install" });
        },
        { timeout: 2_500 },
      );
      expect(seen.every((entry) => entry.driverKind === "grok" && entry.kind === "install")).toBe(
        true,
      );

      seen.length = 0;
      await rm(process.platform === "win32" ? join(brewBin, "grok.cmd") : grokBin);
      await vi.waitFor(
        () => {
          expect(seen).toContainEqual({ driverKind: "grok", kind: "install" });
        },
        { timeout: 2_500 },
      );
    } finally {
      watcher.close();
    }
  });
});
