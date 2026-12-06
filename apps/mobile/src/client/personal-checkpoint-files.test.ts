import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { expect, test, vi } from "vitest";
import {
  dropEarlierCheckpointFormats,
  fileCheckpointStorage,
  personalSessionLabel,
  type CurrentCheckpointSession,
} from "./personal-checkpoint-files.js";

const directory = "/private/personal-stream-v66";
const deploymentId = "dep";
const viewer = { deploymentId, viewerId: "viewer" };
const guard = { ...viewer, fence: 0 };
/** A key as the cache writes it: format, Deployment, viewer, epoch, scope, thread. */
const key = (scope: string) => JSON.stringify([66, deploymentId, "viewer", "e", scope, null]);
const record = (words: string) =>
  JSON.stringify({
    scope: { ...viewer, epoch: "e", scopeKey: "shell", format: 66 },
    fence: 0,
    words,
  });
/** The session store's answer: which sign-in holds the Deployment now, if any. */
const session = (label: string | null) =>
  label === null ? ({ kind: "none" } as const) : ({ kind: "held", label } as const);
const signedIn =
  (label: string | null): CurrentCheckpointSession =>
  async () =>
    session(label);
const onDisk = async (fs: MemoryPrivateFilesystem) => (await fs.listFiles(directory)).toSorted();

async function saved(fs: MemoryPrivateFilesystem) {
  const storage = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  for (const scope of ["shell", "thread:a", "thread:b"])
    expect(await storage.write(key(scope), record(scope), guard)).toBe(true);
  return storage;
}

test("keeps one file per scope and an interrupted write leaves the previous value", async () => {
  const fs = new MemoryPrivateFilesystem();
  const storage = await saved(fs);
  await storage.write(key("thread:a"), record("a2"), guard);
  expect(await storage.read(key("thread:a"))).toBe(record("a2"));
  vi.spyOn(fs, "writeFileAtomic").mockRejectedValue(new Error("The phone ran out of space."));
  await expect(storage.write(key("thread:a"), record("a3"), guard)).rejects.toThrow();
  vi.restoreAllMocks();
  const reopened = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  expect(await reopened.read(key("thread:a"))).toBe(record("a2"));
  expect(await reopened.list()).toHaveLength(3);
});

let stuck: string | undefined;
const failures = {
  "the fence write": (path: string, kind: "write" | "remove") =>
    kind === "write" && path.endsWith("fences.json"),
  // One file refuses to go however often it is asked.
  "one deletion": (path: string, kind: "write" | "remove") =>
    kind === "remove" && (stuck ??= path) === path,
  "the fence write and every deletion": (_path: string, _kind: "write" | "remove") => true,
};

test.each(Object.keys(failures) as (keyof typeof failures)[])(
  "a sign-out where %s fails reports it, and nothing private survives a restart",
  async (failing) => {
    const fs = new MemoryPrivateFilesystem();
    await saved(fs);
    const write = fs.writeFileAtomic.bind(fs);
    const remove = fs.removeFile.bind(fs);
    stuck = undefined;
    vi.spyOn(fs, "writeFileAtomic").mockImplementation(async (path, content) => {
      if (failures[failing](path, "write")) throw new Error("No space left.");
      return write(path, content);
    });
    vi.spyOn(fs, "removeFile").mockImplementation(async (path) => {
      if (failures[failing](path, "remove")) throw new Error("Busy.");
      return remove(path);
    });
    // The session store has already let the session go, as sign-out does before clearing.
    const signedOut = fileCheckpointStorage(fs, directory, signedIn(null));
    await expect(signedOut.clear(() => true, viewer)).rejects.toThrow();
    for (const scope of ["shell", "thread:a"]) expect(await signedOut.read(key(scope))).toBeNull();
    vi.restoreAllMocks();

    const restarted = fileCheckpointStorage(fs, directory, signedIn(null));
    expect(await restarted.list()).toEqual([]);
    for (const scope of ["shell", "thread:a", "thread:b"])
      expect(await restarted.read(key(scope))).toBeNull();
    expect((await onDisk(fs)).filter((name) => name !== "fences.json")).toEqual([]);
  },
);

test.each([0, 1, 2])(
  "a sign-out killed after step %i leaves nothing once the app starts signed out",
  async (failAt) => {
    const fs = new MemoryPrivateFilesystem();
    await saved(fs);
    let step = 0;
    const write = fs.writeFileAtomic.bind(fs);
    const remove = fs.removeFile.bind(fs);
    const die = <T>(run: () => Promise<T>) => {
      if (step++ === failAt + 1) throw new Error("The app was closed.");
      return run();
    };
    vi.spyOn(fs, "writeFileAtomic").mockImplementation((path, content) =>
      die(() => write(path, content)),
    );
    vi.spyOn(fs, "removeFile").mockImplementation((path) => die(() => remove(path)));
    await fileCheckpointStorage(fs, directory, signedIn("login-1"))
      .clear(() => true, viewer)
      .catch(() => undefined);
    vi.restoreAllMocks();
    const restarted = fileCheckpointStorage(fs, directory, signedIn(null));
    expect(await restarted.list()).toEqual([]);
    expect((await onDisk(fs)).filter((name) => name !== "fences.json")).toEqual([]);
  },
);

test("signed in again as someone else, the first sign-in's files are neither read nor kept", async () => {
  const fs = new MemoryPrivateFilesystem();
  const storage = await saved(fs);
  // The first person's sign-out never got to clear anything.
  const next = fileCheckpointStorage(fs, directory, signedIn("login-2"));
  expect(await next.read(key("shell"))).toBeNull();
  expect(await next.list()).toEqual([]);
  expect((await onDisk(fs)).filter((name) => name !== "fences.json")).toEqual([]);
  // Nor can the first sign-in's still-open storage read its own files once the session moved on.
  expect(await storage.read(key("shell"))).toBeNull();
  expect(await next.write(key("shell"), record("theirs"), guard)).toBe(true);
  expect(await next.read(key("shell"))).toBe(record("theirs"));
});

test("a load refuses a file whose session ended before any sweep ran", async () => {
  const fs = new MemoryPrivateFilesystem();
  let label: string | null = "login-1";
  const storage = fileCheckpointStorage(fs, directory, async () => session(label));
  await storage.write(key("shell"), record("shell"), guard);
  label = null;
  expect(await storage.read(key("shell"))).toBeNull();
  expect(await storage.write(key("thread:a"), record("late"), guard)).toBe(false);
});

test("files nothing lists, journals and records under an older fence are deleted on start", async () => {
  const fs = new MemoryPrivateFilesystem();
  await saved(fs);
  const [first] = (await onDisk(fs)).filter((name) => name !== "fences.json");
  fs.put(`${directory}/${first}.new`, "half");
  fs.put(`${directory}/stray.json`, "private");
  fs.put(`${directory}/fences.json`, JSON.stringify({ all: 1, deployments: {}, viewers: {} }));
  const restarted = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  expect(await restarted.list()).toEqual([]);
  expect(await onDisk(fs)).toEqual(["fences.json"]);
});

test("earlier formats' saved state is removed on start, whatever its files", async () => {
  const fs = new MemoryPrivateFilesystem();
  fs.put("/private/personal-stream-v64/checkpoints.json", "[]");
  fs.put("/private/personal-stream-v65/index.json", "{}");
  fs.put("/private/personal-stream-v65/0123456789abcdef.json", "thread:a\nold");
  fs.put("/private/personal-stream-v65/0123456789abcdef.json.new", "thread:a\nhalf");
  await dropEarlierCheckpointFormats(fs, "/private", 66);
  expect(await fs.listFiles("/private/personal-stream-v64")).toEqual([]);
  expect(await fs.listFiles("/private/personal-stream-v65")).toEqual([]);
});

test("a Keychain error during the sweep preserves every file and is asked again on use", async () => {
  const fs = new MemoryPrivateFilesystem();
  await saved(fs);
  const before = await onDisk(fs);
  const remove = vi.spyOn(fs, "removeFile");
  const lookup = vi.fn<CurrentCheckpointSession>().mockRejectedValue(new Error("Keychain locked"));
  const reopened = fileCheckpointStorage(fs, directory, lookup);
  expect(await reopened.list()).toHaveLength(3);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(remove).not.toHaveBeenCalled();
  expect(await reopened.read(key("shell"))).toBeNull();
  expect(await reopened.write(key("shell"), record("new"), guard)).toBe(false);
  expect(await onDisk(fs)).toEqual(before);
  expect(lookup).toHaveBeenCalledTimes(3);
  lookup.mockResolvedValue(session("login-1"));
  expect(await reopened.read(key("shell"))).toBe(record("shell"));
  lookup.mockResolvedValue(session("login-2"));
  expect(await fileCheckpointStorage(fs, directory, lookup).list()).toEqual([]);
  expect(await onDisk(fs)).toEqual([]);
});

test("unavailable fences block reads, writes and clears until the existing fences load", async () => {
  const fs = new MemoryPrivateFilesystem();
  await saved(fs);
  const path = `${directory}/fences.json`;
  const before = JSON.stringify({ all: 4, deployments: {}, viewers: {} });
  fs.put(path, before);
  const read = fs.readFile.bind(fs);
  const fail = vi
    .spyOn(fs, "readFile")
    .mockImplementation((file, maxBytes) =>
      file === path ? Promise.reject(new Error("temporarily unreadable")) : read(file, maxBytes),
    );
  const writes = vi.spyOn(fs, "writeFileAtomic");
  const storage = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  expect(await storage.list()).toEqual([]);
  expect(await storage.read(key("shell"))).toBeNull();
  expect(await storage.write(key("shell"), record("stale"), guard)).toBe(false);
  await expect(storage.fences()).rejects.toThrow("temporarily unreadable");
  await expect(storage.clear(() => true, viewer)).rejects.toThrow("temporarily unreadable");
  expect(writes).not.toHaveBeenCalled();
  expect(await onDisk(fs)).toHaveLength(4);
  fail.mockRestore();
  expect(await storage.fences()).toEqual({ all: 4, deployments: {}, viewers: {} });
  expect(await storage.list()).toEqual([]);
  expect(await storage.write(key("shell"), record("stale"), guard)).toBe(false);
  expect(await storage.write(key("shell"), record("fresh"), { ...guard, fence: 4 })).toBe(true);
  expect(new TextDecoder().decode((await read(path, 4096))!)).toBe(before);
});

test("sweeps a large body through the bounded header reader without decoding its contents", async () => {
  const fs = new MemoryPrivateFilesystem();
  const writer = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  const body = "!".repeat(1024 * 1024);
  expect(await writer.write(key("shell"), body, guard)).toBe(true);
  const [name] = await onDisk(fs);
  const full = (await fs.readFile(`${directory}/${name}`, 2 * 1024 * 1024))!;
  const load = vi.spyOn(fs, "readFile");
  const readHeader = vi.fn(async (_path, maxHeaderBytes: number) => ({
    prefix: full.subarray(0, maxHeaderBytes),
    size: full.byteLength,
  }));
  const next = fileCheckpointStorage(fs, directory, signedIn("login-1"), { readHeader });
  expect(await next.list()).toMatchObject([{ key: key("shell"), bytes: body.length }]);
  expect(readHeader).toHaveBeenCalledExactlyOnceWith(`${directory}/${name}`, 4096);
  expect(load.mock.calls.map(([path]) => path)).toEqual([`${directory}/fences.json`]);
});

test.each(["list", "read"] as const)(
  "retries unreadable startup headers on a later %s without reopening storage",
  async (access) => {
    const fs = new MemoryPrivateFilesystem();
    const writer = fileCheckpointStorage(fs, directory, signedIn("login-1"));
    await writer.write(key("shell"), record("shell"), guard);
    const [name] = await onDisk(fs);
    const readHeader = vi
      .fn(async (path: string, maxHeaderBytes: number) => {
        const file = (await fs.readFile(path, 2 * 1024 * 1024))!;
        return { prefix: file.subarray(0, maxHeaderBytes), size: file.byteLength };
      })
      .mockRejectedValueOnce(new Error("Protected data is unavailable."));
    const reopened = fileCheckpointStorage(fs, directory, signedIn("login-1"), { readHeader });
    expect(await reopened.list()).toEqual([]);
    expect(await onDisk(fs)).toEqual([name]);
    if (access === "read") expect(await reopened.read(key("shell"))).toBe(record("shell"));
    expect(await reopened.list()).toMatchObject([{ key: key("shell") }]);
    expect(await reopened.read(key("shell"))).toBe(record("shell"));
    expect(readHeader).toHaveBeenCalledTimes(2);
  },
);

test("task removal deletes a pending unreadable checkpoint once header reads recover", async () => {
  const fs = new MemoryPrivateFilesystem();
  const writer = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  await writer.write(key("thread:thr_removed"), record("thread:thr_removed"), guard);
  await writer.write(key("thread:thr_kept"), record("thread:thr_kept"), guard);
  const readHeader = vi
    .fn(async (path: string, maxHeaderBytes: number) => {
      const file = (await fs.readFile(path, 2 * 1024 * 1024))!;
      return { prefix: file.subarray(0, maxHeaderBytes), size: file.byteLength };
    })
    .mockRejectedValueOnce(new Error("Protected data is unavailable."))
    .mockRejectedValueOnce(new Error("Protected data is unavailable."));
  const reopened = fileCheckpointStorage(fs, directory, signedIn("login-1"), { readHeader });
  expect(await reopened.list()).toEqual([]);
  await reopened.removeMatching?.((candidate) => candidate.includes("thr_removed"));
  expect(await reopened.list()).toMatchObject([{ key: key("thread:thr_kept") }]);
  expect(await reopened.read(key("thread:thr_removed"))).toBeNull();
  expect(await reopened.read(key("thread:thr_kept"))).toBe(record("thread:thr_kept"));
});

test("task removal deletes a still-unreadable pending checkpoint so it cannot survive restart or unrelated clears", async () => {
  const fs = new MemoryPrivateFilesystem();
  const writer = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  await writer.write(key("thread:thr_removed"), record("thread:thr_removed"), guard);
  const readHeader = vi.fn().mockRejectedValue(new Error("Protected data is unavailable."));
  const reopened = fileCheckpointStorage(fs, directory, signedIn("login-1"), { readHeader });
  expect(await reopened.list()).toEqual([]);
  await reopened.removeMatching?.((candidate) => candidate.includes("thr_removed"));
  // Even after a full app restart with recovered I/O, the removed checkpoint is gone on disk.
  const afterRestart = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  expect(await afterRestart.list()).toEqual([]);
  expect(await afterRestart.read(key("thread:thr_removed"))).toBeNull();
});

test("retrying removeMatching after a transient unlink error deletes the checkpoint on disk", async () => {
  const fs = new MemoryPrivateFilesystem();
  const writer = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  await writer.write(key("thread:thr_retry"), record("thread:thr_retry"), guard);
  const removeSpy = vi
    .spyOn(fs, "removeFile")
    .mockRejectedValueOnce(new Error("Protected data is unavailable."));
  await expect(
    writer.removeMatching?.((candidate) => candidate.includes("thr_retry")),
  ).rejects.toThrow("Protected data is unavailable.");
  await writer.removeMatching?.((candidate) => candidate.includes("thr_retry"));
  expect(removeSpy).toHaveBeenCalledTimes(2);
  const afterRestart = fileCheckpointStorage(fs, directory, signedIn("login-1"));
  expect(await afterRestart.read(key("thread:thr_retry"))).toBeNull();
});

test("checkpoint session lookup distinguishes a protected read error from a missing record", async () => {
  const id = "dep_0192f4a1-1111-4000-8000-000000000001";
  const load = vi.fn().mockRejectedValueOnce(new Error("locked")).mockResolvedValueOnce(null);
  const label = personalSessionLabel({ load }, () => new Date("2026-09-14T00:00:00Z"));
  expect(await label(id)).toEqual({ kind: "unknown" });
  expect(await label(id)).toEqual({ kind: "none" });
});

test("rechecks the fence and lease after the credential or body read crosses a clear", async () => {
  const fs = new MemoryPrivateFilesystem();
  const lookup = vi.fn<CurrentCheckpointSession>().mockResolvedValue(session("login-1"));
  const storage = fileCheckpointStorage(fs, directory, lookup);
  await storage.write(key("shell"), record("old"), guard);
  const loading = Promise.withResolvers<Awaited<ReturnType<CurrentCheckpointSession>>>();
  lookup.mockReturnValueOnce(loading.promise);
  const read = storage.read(key("shell"));
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  await storage.clear(() => true, viewer);
  loading.resolve(session("login-1"));
  expect(await read).toBeNull();

  const holding = Promise.withResolvers<Awaited<ReturnType<CurrentCheckpointSession>>>();
  let current = true;
  lookup.mockReturnValueOnce(holding.promise);
  const write = storage.write(key("shell"), record("old writer"), {
    ...guard,
    fence: 1,
    isCurrent: () => current,
  });
  current = false;
  holding.resolve(session("login-1"));
  expect(await write).toBe(false);
  expect(await storage.list()).toEqual([]);
});
