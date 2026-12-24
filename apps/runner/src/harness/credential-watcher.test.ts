import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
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

  it("ignores atomic rewrites with identical content (e.g. Muse keychain refresh) while detecting real changes", async () => {
    const home = await mkdtemp(join(tmpdir(), "opensteer-muse-noop-rewrite-"));
    cleanups.push(home);
    const museConfigDir = join(home, ".config", "muse");
    const fxDir = join(home, ".fx");
    await mkdir(museConfigDir, { recursive: true });
    await mkdir(fxDir, { recursive: true });
    const authPath = join(museConfigDir, "auth.json");
    const initialBody = JSON.stringify({
      schema_version: 2,
      providers: { meta: { storage: "keychain", user_email: "a@example.com" } },
    });
    await writeFile(authPath, initialBody);

    const seen: { driverKind: string; kind: AmbientWatchEventKind }[] = [];
    const watcher = new AmbientCredentialWatcher({
      debounceMs: 40,
      environment: { HOME: home, XDG_CONFIG_HOME: join(home, ".config") },
      homeDirectory: home,
      onChanged: (driverKind, kind) => seen.push({ driverKind, kind }),
    });

    try {
      // Atomic replacement with identical bytes (new inode, same content) must not fire.
      const tmpPath = join(museConfigDir, ".auth.json.tmp");
      await writeFile(tmpPath, initialBody);
      await rename(tmpPath, authPath);

      // Trigger a sentinel change on another driver and wait for its debounced delivery.
      await writeFile(join(fxDir, "auth.json"), '{"sentinel":1}');
      await vi.waitFor(
        () => {
          expect(seen).toContainEqual({ driverKind: "fx", kind: "credential" });
        },
        { timeout: 2_000 },
      );
      expect(seen.some((entry) => entry.driverKind === "muse")).toBe(false);

      // A genuine external account change (logout/deletion) must still fire.
      await rm(authPath);
      await vi.waitFor(
        () => {
          expect(seen).toContainEqual({ driverKind: "muse", kind: "credential" });
        },
        { timeout: 2_000 },
      );
    } finally {
      watcher.close();
    }
  });

  it("ignores unrelated dotfiles and temp files in shared install directories like ~/.local/bin", async () => {
    const home = await mkdtemp(join(tmpdir(), "opensteer-local-bin-noise-"));
    cleanups.push(home);
    const localBin = join(home, ".local", "bin");
    const fxDir = join(home, ".fx");
    await mkdir(localBin, { recursive: true });
    await mkdir(fxDir, { recursive: true });

    const seen: { driverKind: string; kind: AmbientWatchEventKind }[] = [];
    const watcher = new AmbientCredentialWatcher({
      debounceMs: 40,
      environment: { HOME: home },
      homeDirectory: home,
      onChanged: (driverKind, kind) => seen.push({ driverKind, kind }),
    });

    try {
      await writeFile(join(localBin, ".muse-launcher.abc123"), "");
      await writeFile(join(localBin, ".muse-update-checked-at"), "1797768299\n");

      await writeFile(join(fxDir, "auth.json"), '{"sentinel":1}');
      await vi.waitFor(
        () => {
          expect(seen).toContainEqual({ driverKind: "fx", kind: "credential" });
        },
        { timeout: 2_000 },
      );
      expect(seen.some((entry) => entry.driverKind === "muse")).toBe(false);

      // Installing the actual `muse` binary must notify only `muse`.
      seen.length = 0;
      const museBin = join(localBin, "muse");
      await writeFile(museBin, "#!/bin/sh\necho muse\n", { mode: 0o644 });
      await vi.waitFor(
        () => {
          expect(seen).toEqual([{ driverKind: "muse", kind: "install" }]);
        },
        { timeout: 2_000 },
      );

      // Making an already-present binary executable must also be observed.
      if (process.platform !== "win32") {
        seen.length = 0;
        await chmod(museBin, 0o755);
        await vi.waitFor(
          () => {
            expect(seen).toEqual([{ driverKind: "muse", kind: "install" }]);
          },
          { timeout: 2_000 },
        );
      }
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

  describe("Claude Code's shared settings file", () => {
    const signedIn = {
      numStartups: 1,
      oauthAccount: { accountUuid: "account-1", emailAddress: "a@example.com" },
    };

    async function claudeHome(works: boolean) {
      const home = await mkdtemp(join(tmpdir(), "opensteer-claude-account-"));
      cleanups.push(home);
      const write = async (body: unknown) => {
        const temporary = join(home, ".claude.json.tmp");
        await writeFile(temporary, typeof body === "string" ? body : JSON.stringify(body));
        await rename(temporary, join(home, ".claude.json"));
      };
      await write(signedIn);
      // Asked only once a rewrite was found to leave the account as it was, just before the notice.
      const accountWorks = vi.fn(() => works);
      const seen: string[] = [];
      const watcher = new AmbientCredentialWatcher({
        accountWorks,
        debounceMs: 40,
        environment: { HOME: home },
        homeDirectory: home,
        onChanged: (driverKind) => seen.push(driverKind),
      });
      return { accountWorks, seen, watcher, write };
    }

    it("passes over counters and caches while the account works", async () => {
      const { accountWorks, seen, watcher, write } = await claudeHome(true);
      try {
        for (let numStartups = 2; numStartups < 6; numStartups += 1) {
          accountWorks.mockClear();
          await write({ ...signedIn, numStartups, pluginUsage: { numStartups } });
          await vi.waitFor(() => expect(accountWorks).toHaveBeenCalled(), { timeout: 2_000 });
          expect(seen).toEqual([]);
        }
      } finally {
        watcher.close();
      }
    });

    it.each([
      ["another account", { ...signedIn, oauthAccount: { accountUuid: "account-2" } }],
      ["a sign-out", { numStartups: 2 }],
      ["an API key", { ...signedIn, primaryApiKey: "key" }],
      ["a file that cannot be read as JSON", '{"numStartups":'],
      ["a file that holds something else", "null"],
    ])("notices %s while the account works", async (_name, body) => {
      const { seen, watcher, write } = await claudeHome(true);
      try {
        await write(body);
        await vi.waitFor(() => expect(seen).toEqual(["claude"]), { timeout: 2_000 });
      } finally {
        watcher.close();
      }
    });

    it("notices any rewrite while the account is not known to work, as signing in to it again may change nothing else", async () => {
      const { seen, watcher, write } = await claudeHome(false);
      try {
        await write({ ...signedIn, numStartups: 2 });
        await vi.waitFor(() => expect(seen).toEqual(["claude"]), { timeout: 2_000 });
        await write({ ...signedIn, numStartups: 3 });
        await vi.waitFor(() => expect(seen).toEqual(["claude", "claude"]), { timeout: 2_000 });
      } finally {
        watcher.close();
      }
    });

    it("counts a rewrite it passed over once the account stops working", async () => {
      const { accountWorks, seen, watcher, write } = await claudeHome(true);
      try {
        await write({ ...signedIn, numStartups: 2 });
        await vi.waitFor(() => expect(accountWorks).toHaveBeenCalled(), { timeout: 2_000 });
        expect(seen).toEqual([]);
        accountWorks.mockReturnValue(false);
        watcher.recheck("claude");
        await vi.waitFor(() => expect(seen).toEqual(["claude"]), { timeout: 2_000 });
      } finally {
        watcher.close();
      }
    });
  });
});
