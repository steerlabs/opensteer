import * as files from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import {
  createPrivateFileAtomically,
  readPrivateFileText,
  replacePrivateFileAtomically,
  serializePrivateFileCommit,
} from "./atomicPrivateFile.js";
import { tightenPrivateDirectory } from "./privateFiles.js";
import { withTimeout } from "./withTimeout.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    chmod: vi.fn(original.chmod),
    link: vi.fn(original.link),
    open: vi.fn(original.open),
    rm: vi.fn(original.rm),
  };
});

it("checks owner authority after the temporary file write, immediately before publication", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-publication-"));
  const target = path.join(root, "state.json");
  await files.writeFile(target, "committed", { mode: 0o600 });
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const originalOpen = (
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  ).open;
  const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    const handle = await originalOpen(name, flags, mode);
    if (typeof name === "string" && name.startsWith(`${target}.tmp-`)) {
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementation(async (data, options) => {
        await write(data, options);
        entered.resolve();
        await released.promise;
      });
    }
    return handle;
  });
  let current = true;
  const publishing = replacePrivateFileAtomically(target, "abandoned", () => {
    if (!current) throw new Error("Owner retired before publication.");
  });
  const refused = expect(publishing).rejects.toThrow("Owner retired before publication.");
  try {
    await withTimeout(entered.promise, 1_000, {
      timeoutError: () => new Error("Temporary write never started."),
    });
    current = false;
    released.resolve();
    await refused;
    expect(await files.readFile(target, "utf8")).toBe("committed");
    expect(await files.readdir(root)).toEqual(["state.json"]);
  } finally {
    released.resolve();
    await publishing.catch(() => undefined);
    opening.mockRestore();
    await files.rm(root, { recursive: true, force: true });
  }
});

it("keeps a replacement publisher behind an already-issued commit until it settles", async () => {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const first = serializePrivateFileCommit("owned-profile-file", async () => {
    entered.resolve();
    await released.promise;
  });
  await withTimeout(entered.promise, 1_000, {
    timeoutError: () => new Error("First commit never started."),
  });
  const replacement = vi.fn(async () => {});
  const second = serializePrivateFileCommit("owned-profile-file", replacement);
  try {
    await Promise.resolve();
    expect(replacement).not.toHaveBeenCalled();
    released.resolve();
    await withTimeout(Promise.all([first, second]), 1_000, {
      timeoutError: () => new Error("Replacement commit never acquired publication ownership."),
    });
    expect(replacement).toHaveBeenCalledOnce();
  } finally {
    released.resolve();
    await Promise.all([first, second]);
  }
});

it("keeps what was asked for last when an earlier write is slower", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-order-"));
  const target = path.join(root, "state.json");
  const originalOpen = (
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  ).open;
  let second: Promise<void> | undefined;
  const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    const handle = await originalOpen(name, flags, mode);
    const write = handle.writeFile.bind(handle);
    vi.spyOn(handle, "writeFile").mockImplementation(async (data, options) => {
      // Leaves the second time to overtake the first, which it must not use.
      if (String(data) === "first")
        await withTimeout(second!, 200, { timeoutError: () => new Error("Still in line.") }).catch(
          () => undefined,
        );
      await write(data, options);
    });
    return handle;
  });
  try {
    const first = replacePrivateFileAtomically(target, "first");
    second = replacePrivateFileAtomically(target, "second");
    await Promise.all([first, second]);
    expect(await files.readFile(target, "utf8")).toBe("second");
    expect(await files.readdir(root)).toEqual(["state.json"]);
  } finally {
    opening.mockRestore();
    await files.rm(root, { recursive: true, force: true });
  }
});

it("reads the newer file when an atomic replace lands between its check and open", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-read-replace-"));
  const target = path.join(root, "state.json");
  await files.writeFile(target, "older", { mode: 0o600 });
  const originalOpen = (
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  ).open;
  let replacements = 1;
  const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    if (name === target && replacements > 0) {
      replacements -= 1;
      const next = `${target}.next`;
      await files.writeFile(next, "newer", { mode: 0o600 });
      await files.rename(next, target);
    }
    return originalOpen(name, flags, mode);
  });
  const errors = { invalid: () => new Error("invalid"), exposed: () => new Error("exposed") };
  try {
    await expect(readPrivateFileText(target, 1024, errors)).resolves.toBe("newer");
    replacements = Number.POSITIVE_INFINITY;
    await expect(readPrivateFileText(target, 1024, errors)).rejects.toThrow("invalid");
  } finally {
    opening.mockRestore();
    await files.rm(root, { recursive: true, force: true });
  }
});

it("flushes the temporary file before publishing the real name and syncs the directory", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-create-order-"));
  const target = path.join(root, "credential-v1.key");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const events: string[] = [];
  const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    const handle = await actual.open(name, flags, mode);
    if (typeof name === "string" && name.startsWith(`${target}.tmp-`)) {
      events.push("open:tmp");
      const origChmod = handle.chmod.bind(handle);
      vi.spyOn(handle, "chmod").mockImplementation(async (m) => {
        events.push("chmod:tmp");
        return origChmod(m);
      });
      const origWrite = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementation(async (data, options) => {
        events.push("write:tmp");
        return origWrite(data, options);
      });
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        // The real name must not exist yet when the temporary file is flushed.
        await expect(actual.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
        events.push("sync:tmp");
        return origSync();
      });
      const origClose = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        events.push("close:tmp");
        return origClose();
      });
    } else if (name === root) {
      events.push("open:dir");
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        events.push("sync:dir");
        return origSync();
      });
      const origClose = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        events.push("close:dir");
        return origClose();
      });
    }
    return handle;
  });
  const linking = vi.spyOn(files, "link").mockImplementation(async (existing, next) => {
    if (next === target) events.push("link:target");
    return actual.link(existing, next);
  });
  const removing = vi.spyOn(files, "rm").mockImplementation(async (name, options) => {
    if (typeof name === "string" && name.startsWith(`${target}.tmp-`)) events.push("rm:tmp");
    return actual.rm(name, options);
  });
  try {
    await expect(createPrivateFileAtomically(target, "secret-key\n")).resolves.toBe(true);
    expect(await actual.readFile(target, "utf8")).toBe("secret-key\n");
    expect(await actual.readdir(root)).toEqual(["credential-v1.key"]);
    if (process.platform !== "win32") {
      expect((await actual.lstat(target)).mode & 0o777).toBe(0o600);
      expect(events).toEqual([
        "open:tmp",
        "chmod:tmp",
        "write:tmp",
        "sync:tmp",
        "close:tmp",
        "link:target",
        "rm:tmp",
        "open:dir",
        "sync:dir",
        "close:dir",
      ]);
    } else {
      expect(events).toEqual([
        "open:tmp",
        "write:tmp",
        "sync:tmp",
        "close:tmp",
        "link:target",
        "rm:tmp",
      ]);
    }
  } finally {
    opening.mockRestore();
    linking.mockRestore();
    removing.mockRestore();
    await actual.rm(root, { recursive: true, force: true });
  }
});

it("leaves an existing file untouched byte for byte, including a zero-byte file", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-create-existing-"));
  const existing = path.join(root, "existing.key");
  const empty = path.join(root, "empty.key");
  try {
    await files.writeFile(existing, "original-bytes\n", { mode: 0o600 });
    await files.writeFile(empty, "", { mode: 0o600 });
    const beforeExisting = await files.lstat(existing);
    const beforeEmpty = await files.lstat(empty);

    await expect(createPrivateFileAtomically(existing, "replacement\n")).resolves.toBe(false);
    await expect(createPrivateFileAtomically(empty, "replacement\n")).resolves.toBe(false);

    expect(await files.readFile(existing, "utf8")).toBe("original-bytes\n");
    expect((await files.lstat(existing)).ino).toBe(beforeExisting.ino);
    expect(await files.readFile(empty, "utf8")).toBe("");
    expect((await files.lstat(empty)).ino).toBe(beforeEmpty.ino);
    expect((await files.readdir(root)).sort()).toEqual(["empty.key", "existing.key"]);
  } finally {
    await files.rm(root, { recursive: true, force: true });
  }
});

it("gives two concurrent creations one surviving file and leaves no temporary files", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-create-race-"));
  const target = path.join(root, "identity.key");
  try {
    const outcomes = await Promise.all([
      createPrivateFileAtomically(target, "first-key\n"),
      createPrivateFileAtomically(target, "second-key\n"),
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const stored = await files.readFile(target, "utf8");
    expect(stored === "first-key\n" || stored === "second-key\n").toBe(true);
    expect(await files.readdir(root)).toEqual(["identity.key"]);
  } finally {
    await files.rm(root, { recursive: true, force: true });
  }
});

it("leaves neither the real name nor a temporary file when write, sync, or link fails", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-create-fail-"));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  try {
    for (const stage of ["write", "sync", "link"] as const) {
      const target = path.join(root, `fail-${stage}.key`);
      const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
        const handle = await actual.open(name, flags, mode);
        if (typeof name === "string" && name.startsWith(`${target}.tmp-`)) {
          if (stage === "write") {
            vi.spyOn(handle, "writeFile").mockRejectedValueOnce(
              new Error("simulated write failure"),
            );
          } else if (stage === "sync") {
            vi.spyOn(handle, "sync").mockRejectedValueOnce(new Error("simulated sync failure"));
          }
        }
        return handle;
      });
      const linking = vi.spyOn(files, "link").mockImplementation(async (existing, next) => {
        if (stage === "link" && next === target) {
          throw Object.assign(new Error("simulated link failure"), { code: "EACCES" });
        }
        return actual.link(existing, next);
      });
      try {
        await expect(createPrivateFileAtomically(target, "secret\n")).rejects.toThrow(
          `simulated ${stage} failure`,
        );
        await expect(actual.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await actual.readdir(root)).toEqual([]);
      } finally {
        opening.mockRestore();
        linking.mockRestore();
      }
    }
  } finally {
    await actual.rm(root, { recursive: true, force: true });
  }
});

it("flushes and links on Windows without POSIX chmod or directory sync", async () => {
  const root = await files.mkdtemp(path.join(tmpdir(), "private-create-win32-"));
  const target = path.join(root, "credential-v1.key");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const chmodSpy = vi.spyOn(files, "chmod");
  let syncedTmp = false;
  let openedDir = false;
  const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    if (name === root) openedDir = true;
    const handle = await actual.open(name, flags, mode);
    if (typeof name === "string" && name.startsWith(`${target}.tmp-`)) {
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        syncedTmp = true;
        return origSync();
      });
      vi.spyOn(handle, "chmod").mockImplementation(async () => {
        throw new Error("handle.chmod must not run on win32");
      });
    }
    return handle;
  });
  try {
    chmodSpy.mockClear();
    await expect(createPrivateFileAtomically(target, "windows-key\n")).resolves.toBe(true);
    expect(syncedTmp).toBe(true);
    expect(openedDir).toBe(false);
    expect(chmodSpy).not.toHaveBeenCalled();
    expect(await actual.readFile(target, "utf8")).toBe("windows-key\n");
    await expect(createPrivateFileAtomically(target, "other-key\n")).resolves.toBe(false);
    expect(await actual.readFile(target, "utf8")).toBe("windows-key\n");
  } finally {
    platform.mockRestore();
    opening.mockRestore();
    chmodSpy.mockRestore();
    await actual.rm(root, { recursive: true, force: true });
  }
});

it("still syncs the directory when losing a creation race (EEXIST)", async () => {
  if (process.platform === "win32") return;
  const root = await files.mkdtemp(path.join(tmpdir(), "private-create-loser-sync-"));
  const target = path.join(root, "credential-v1.key");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  await actual.writeFile(target, "winner\n", { mode: 0o600 });
  let syncedDir = false;
  const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    const handle = await actual.open(name, flags, mode);
    if (name === root) {
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        syncedDir = true;
        return origSync();
      });
    }
    return handle;
  });
  try {
    await expect(createPrivateFileAtomically(target, "loser\n")).resolves.toBe(false);
    expect(syncedDir).toBe(true);
    expect(await actual.readFile(target, "utf8")).toBe("winner\n");
  } finally {
    opening.mockRestore();
    await actual.rm(root, { recursive: true, force: true });
  }
});

it("flushes newly created parent directories from the first created folder down", async () => {
  if (process.platform === "win32") return;
  const root = await files.mkdtemp(path.join(tmpdir(), "private-create-parents-"));
  const firstCreated = path.join(root, "a");
  const leafDir = path.join(firstCreated, "b");
  const target = path.join(leafDir, "credential-v1.key");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const syncedDirs: string[] = [];
  const opening = vi.spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    const handle = await actual.open(name, flags, mode);
    if (typeof name === "string" && (name === root || name === firstCreated || name === leafDir)) {
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        syncedDirs.push(name);
        return origSync();
      });
    }
    return handle;
  });
  try {
    await expect(createPrivateFileAtomically(target, "secret\n")).resolves.toBe(true);
    expect(syncedDirs).toContain(root);
    expect(syncedDirs).toContain(firstCreated);
    expect(syncedDirs).toContain(leafDir);
    expect((await actual.lstat(firstCreated)).mode & 0o777).toBe(0o700);
    expect((await actual.lstat(leafDir)).mode & 0o777).toBe(0o700);
  } finally {
    opening.mockRestore();
    await actual.rm(root, { recursive: true, force: true });
  }
});

it("tightens loose private directories while leaving 0700/0500 untouched and allowing non-writable EROFS", async () => {
  if (process.platform === "win32") return;
  const root = await files.mkdtemp(path.join(tmpdir(), "private-tighten-dir-"));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const chmodSpy = vi.spyOn(files, "chmod");
  try {
    await actual.chmod(root, 0o700);
    chmodSpy.mockClear();
    await tightenPrivateDirectory(root);
    expect(chmodSpy).not.toHaveBeenCalled();

    await actual.chmod(root, 0o500);
    chmodSpy.mockClear();
    await tightenPrivateDirectory(root);
    expect(chmodSpy).not.toHaveBeenCalled();
    expect((await actual.stat(root)).mode & 0o777).toBe(0o500);

    await actual.chmod(root, 0o755);
    chmodSpy.mockClear();
    await tightenPrivateDirectory(root);
    expect(chmodSpy).toHaveBeenCalledWith(root, 0o700);
    expect((await actual.stat(root)).mode & 0o777).toBe(0o700);

    await actual.chmod(root, 0o755);
    chmodSpy.mockRejectedValueOnce(Object.assign(new Error("read-only"), { code: "EROFS" }));
    await expect(tightenPrivateDirectory(root)).resolves.toBeUndefined();

    await actual.chmod(root, 0o775);
    chmodSpy.mockRejectedValueOnce(Object.assign(new Error("read-only"), { code: "EROFS" }));
    await expect(tightenPrivateDirectory(root)).rejects.toMatchObject({ code: "EROFS" });
  } finally {
    chmodSpy.mockRestore();
    await actual.chmod(root, 0o700).catch(() => undefined);
    await actual.rm(root, { recursive: true, force: true });
  }
});
