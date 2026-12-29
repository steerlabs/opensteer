import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const lstatSpy = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      await lstatSpy(...args);
      return actual.lstat(...args);
    }) as typeof actual.lstat,
  };
});

import { readAgentHomeSettings, watchAgentHomeSettings } from "./agent-home-settings.js";

beforeEach(() => {
  lstatSpy.mockClear();
});

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});
async function home() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "agent-home-settings-")));
  homes.push(path);
  return path;
}

it("reads settings.json and says exactly where a broken one is wrong", async () => {
  const path = await home();
  const file = join(path, "settings.json");
  expect(await readAgentHomeSettings(path)).toEqual({ status: "missing" });
  await writeFile(file, JSON.stringify({ backgroundModels: { naming: [{ engine: "codex" }] } }));
  expect(await readAgentHomeSettings(path)).toEqual({
    status: "valid",
    settings: { backgroundModels: { naming: [{ engine: "codex" }] } },
  });
  await writeFile(
    file,
    JSON.stringify({
      theme: "old-theme",
      taskTitleInstructions: "Keep titles short.",
      backgroundModels: { naming: [{ engine: "codex" }] },
    }),
  );
  expect(await readAgentHomeSettings(path)).toEqual({
    status: "valid",
    settings: {
      taskTitleInstructions: "Keep titles short.",
      backgroundModels: { naming: [{ engine: "codex" }] },
    },
  });
  await writeFile(file, '{\n  "backgroundModels": {\n    "naming": [,]\n  }\n}');
  expect(await readAgentHomeSettings(path)).toMatchObject({
    status: "invalid",
    error: { path: file, line: 3, column: 16, message: "Unexpected token ','" },
  });
  await writeFile(file, "");
  expect(await readAgentHomeSettings(path)).toMatchObject({
    status: "invalid",
    error: { path: file, line: 1, column: 1, message: "Unexpected end of JSON input" },
  });
  await writeFile(file, JSON.stringify({ backgroundModels: { naming: [{ engine: "nope" }] } }));
  expect(await readAgentHomeSettings(path)).toEqual({
    status: "invalid",
    error: { path: file, at: "backgroundModels.naming.0.engine", message: "Unknown engine" },
  });
  await rm(file);
  const elsewhere = join(await home(), "secret.json");
  await writeFile(elsewhere, "{}");
  await symlink(elsewhere, file);
  expect(await readAgentHomeSettings(path)).toMatchObject({
    status: "invalid",
    error: { path: file, message: "It must be a regular file, not a link or a folder" },
  });
});

it("reports an edit made just after the first settings read", async () => {
  const path = await home();
  const file = join(path, "settings.json");
  await writeFile(file, "{}");
  const changed = vi.fn();
  const edited = Promise.withResolvers<void>();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  // Hold any async lookup started by the watcher, leaving the Runner's read free to finish.
  lstatSpy.mockReturnValueOnce(edited.promise);
  const stop = watchAgentHomeSettings(path, changed);
  lstatSpy.mockReset();
  try {
    expect(await readAgentHomeSettings(path)).toEqual({ status: "valid", settings: {} });
    await writeFile(file, JSON.stringify({ taskTitleInstructions: "Keep titles short." }));
    edited.resolve();
    vi.advanceTimersByTime(30_000);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(await readAgentHomeSettings(path)).toEqual({
      status: "valid",
      settings: { taskTitleInstructions: "Keep titles short." },
    });
  } finally {
    edited.resolve();
    stop();
    vi.useRealTimers();
  }
});

it("recovers without a directory watcher and stops reporting after disconnect", async () => {
  const root = await home();
  const path = join(root, "returning");
  const changed = vi.fn();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stop = watchAgentHomeSettings(path, changed);
  try {
    await mkdir(path);
    await writeFile(join(path, "notes"), "unrelated");
    await writeFile(join(path, "settings.json"), "{}");
    vi.advanceTimersByTime(2_000);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("notices settings.json replaced the way editors and agents write it, and nothing else", async () => {
  const path = await home();
  const changed = vi.fn();
  const stop = watchAgentHomeSettings(path, changed);
  try {
    await mkdir(join(path, "notes"));
    await writeFile(join(path, "notes", "today.md"), "plan");
    await writeFile(join(path, "settings.json.tmp"), "{}");
    await rename(join(path, "settings.json.tmp"), join(path, "settings.json"));
    await vi.waitFor(
      () => expect(changed, "the replaced settings.json went unnoticed").toHaveBeenCalled(),
      {
        timeout: 5_000,
      },
    );
  } finally {
    stop();
  }
});

it("does not poll settings.json every 2 seconds while the directory watcher is active", async () => {
  const path = await home();
  const changed = vi.fn();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stop = watchAgentHomeSettings(path, changed);
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lstatSpy).not.toHaveBeenCalled();

    // The slow resume-safety check still runs at 30 s.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lstatSpy).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it("recovers and re-attaches promptly when Agent home is moved away and replaced with a new folder", async () => {
  const root = await home();
  const dir = join(root, "home");
  const movedAway = join(root, "home-old");
  const replacement = join(root, "home-new");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "settings.json"), JSON.stringify({ theme: "old" }));
  await mkdir(replacement, { recursive: true });
  await writeFile(join(replacement, "settings.json"), JSON.stringify({ theme: "restored" }));

  const changed = vi.fn();
  const stop = watchAgentHomeSettings(dir, changed);
  try {
    // Move Agent home away and swap in a new folder containing a new settings.json.
    // Must fire within a few seconds (not waiting for the 30 s safety poll).
    await rename(dir, movedAway);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1), { timeout: 4_000 });

    await rename(replacement, dir);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2), { timeout: 4_000 });

    // Subsequent edit in the new folder must also be noticed quickly via the re-attached watcher.
    await writeFile(join(dir, "settings.json"), JSON.stringify({ theme: "edited" }));
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(3), { timeout: 2_000 });
  } finally {
    stop();
  }
});
