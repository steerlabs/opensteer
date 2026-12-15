import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  loadDesktopUpdateFollowRecord,
  loadDesktopUpdatePreference,
} from "./desktop-update-preference.js";
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function directory() {
  const dir = await mkdtemp(path.join(tmpdir(), "update-preference-"));
  directories.push(dir);
  return dir;
}
it("defaults to stable (or the caller's build track) and reloads persisted selection after restart", async () => {
  const dir = await directory();
  const betaDefault = await loadDesktopUpdatePreference(dir, vi.fn(), "beta");
  expect(betaDefault.channel).toBe("beta");
  const preference = await loadDesktopUpdatePreference(dir, vi.fn());
  expect(preference.channel).toBe("stable");
  await preference.save("beta");
  expect(JSON.parse(await readFile(path.join(dir, "update-channel.json"), "utf8"))).toEqual({
    channel: "beta",
  });
  expect((await loadDesktopUpdatePreference(dir, vi.fn(), "stable")).channel).toBe("beta");
  await preference.save("stable");
  expect((await loadDesktopUpdatePreference(dir, vi.fn(), "beta")).channel).toBe("stable");
});
it.each([
  ['{"channel":"nightly"}', "invalid"],
  ['{"channel":', "corrupt"],
])("defaults safely with a fixed log reason: %s", async (content, reason) => {
  const dir = await directory();
  await writeFile(path.join(dir, "update-channel.json"), content!);
  const log = vi.fn();
  expect((await loadDesktopUpdatePreference(dir, log, "beta")).channel).toBe("beta");
  expect(log).toHaveBeenCalledWith("desktop.update.preference-defaulted", { reason });
});

it("keeps the last main computer saved, however the saves overlap", async () => {
  const dir = await directory();
  const studio = { deploymentId: "studio", name: "Studio", version: null, channel: null };
  const read = { ...studio, version: "0.1.400", channel: "stable" as const };
  const saved = async () => (await loadDesktopUpdateFollowRecord(dir, vi.fn())).record;
  const { save } = await loadDesktopUpdateFollowRecord(dir, vi.fn());
  await Promise.all([save(studio), save(read)]);
  expect(await saved()).toEqual(read);
  await Promise.all([save(studio), save(null)]);
  expect(await saved()).toBeNull();
  await Promise.all([save(null), save(read)]);
  expect(await saved()).toEqual(read);
});
