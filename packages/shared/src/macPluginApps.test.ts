import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureMacPluginFolder,
  macPluginAppFilesFolder,
  macPluginAppLock,
} from "./macPluginApps.js";

const calendar = "com.opensteer.plugin.apple-calendar";
afterEach(() => {
  vi.unstubAllEnvs();
});

it("finds a plugin's folder where macOS starts it, whatever $HOME says", () => {
  vi.stubEnv("HOME", "/tmp/somewhere");
  const plugins = path.join(
    realpathSync(userInfo().homedir),
    "Library/Application Support/Opensteer/Plugins",
  );
  expect(macPluginAppFilesFolder(calendar)).toBe(path.join(plugins, calendar, "Files"));
  expect(macPluginAppLock(calendar)).toBe(path.join(plugins, "apple-calendar.lock"));
});

describe.skipIf(process.platform !== "darwin")("ensureMacPluginFolder", () => {
  it("closes the folder to others, and refuses one reached through a link", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "mac-plugin-folder-")));
    try {
      const folder = path.join(root, "Opensteer", "Plugins");
      await ensureMacPluginFolder(folder);
      await chmod(folder, 0o755);
      await ensureMacPluginFolder(folder);
      expect((await stat(folder)).mode & 0o777).toBe(0o700);

      const elsewhere = path.join(root, "elsewhere", "Plugins");
      await mkdir(elsewhere, { mode: 0o755, recursive: true });
      await symlink(path.dirname(elsewhere), path.join(root, "linked"));
      await symlink(elsewhere, path.join(root, "itself"));
      for (const linked of [path.join(root, "linked", "Plugins"), path.join(root, "itself")])
        await expect(ensureMacPluginFolder(linked)).rejects.toThrow("is a link");
      expect((await stat(elsewhere)).mode & 0o777).toBe(0o755);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
