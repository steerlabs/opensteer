import { credentialStorageError, type NativeOAuthManager } from "@opensteer/client/auth";
import { createPersonalStreamCache, personalCacheFormat } from "@opensteer/client/host";
import { createId } from "@opensteer/core";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { expect, test, vi } from "vitest";
import { testDeploymentConnection } from "../../test-support/deployment-fixtures.js";
import { MemorySecureStore } from "../platform/memory-secure-store.js";
import { createSecureRecordStore } from "../platform/secure-record-store.js";
import { createPersonalSessionStore } from "./personal-session-store.js";
import {
  checkpointDenials,
  dropObsoleteCheckpoints,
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

test("a clean launch checks Documents once across all sessions and never waits on erasure", async () => {
  const files = new MemoryPrivateFilesystem();
  const list = vi.spyOn(files, "listFiles");
  const exists = vi.spyOn(files, "fileExists");
  const read = vi.spyOn(files, "readFile");
  const mark = vi.spyOn(files, "writeFileExclusive");
  const erase = vi.fn(async () => {});
  const denials = checkpointDenials(files, erase);
  const current = denials.guard(signedIn("login"));
  const a = createId("deployment");
  const b = createId("deployment");
  await expect(Promise.all([current(a), current(b), current(a)])).resolves.toEqual(
    Array(3).fill(session("login")),
  );
  expect(list).toHaveBeenCalledExactlyOnceWith(files.root);
  expect(exists).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
  expect(erase).not.toHaveBeenCalled();
});

test("an empty marker retries on startup and blocks just its Deployment through successful erasure", async () => {
  const files = new MemoryPrivateFilesystem();
  const id = createId("deployment");
  const path = `${files.root}/${id}.deny`;
  files.put(path, "");
  const clearing = Promise.withResolvers<void>();
  const erase = vi.fn(() => clearing.promise);
  const denials = checkpointDenials(files, erase);
  const current = denials.guard(signedIn("login"));
  expect(await current(id)).toEqual(session(null));
  expect(erase).toHaveBeenCalledExactlyOnceWith(id);
  expect(await current(createId("deployment"))).toEqual(session("login"));
  const joined = denials.invalidate(id);
  expect(files.text(path)).toBe("");
  clearing.resolve();
  await joined;
  expect(erase).toHaveBeenCalledOnce();
  expect(files.text(path)).toBeNull();
  expect(await current(id)).toEqual(session("login"));
});

test("unreadable denial state preserves files but refuses reads and writes until foreground", async () => {
  const files = new MemoryPrivateFilesystem();
  await saved(files);
  const before = await onDisk(files);
  vi.spyOn(files, "listFiles").mockRejectedValueOnce(new Error("Documents unavailable"));
  const denials = checkpointDenials(files, async () => {});
  const storage = fileCheckpointStorage(files, directory, denials.guard(signedIn("login-1")));
  await expect(storage.read(key("shell"))).rejects.toThrow("could not be read");
  expect(await storage.write(key("new"), "private", guard)).toBe(false);
  expect(await onDisk(files)).toEqual(before);
  await denials.retry();
  expect(await storage.read(key("shell"))).toBe(record("shell"));
});

test("a failed erasure denies a held credential, including in-flight lookups, until the next wipe succeeds", async () => {
  const files = new MemoryPrivateFilesystem();
  const id = createId("deployment");
  const path = `${files.root}/${id}.deny`;
  const erase = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Busy"));
  const denials = checkpointDenials(files, erase);
  const lookup = Promise.withResolvers<ReturnType<typeof session>>();
  const entered = Promise.withResolvers<void>();
  const current = denials.guard(() => {
    entered.resolve();
    return lookup.promise;
  });
  const reading = current(id);
  await entered.promise;
  await denials.invalidate(id);
  lookup.resolve(session("login"));
  expect(await reading).toEqual(session(null));
  expect(files.text(path)).toBe("");
  const storage = fileCheckpointStorage(files, directory, current);
  const scope = JSON.stringify([66, id, "viewer", "e", "shell", null]);
  const held = { ...guard, deploymentId: id };
  expect(await storage.write(scope, "private", held)).toBe(false);
  await denials.invalidate(id);
  expect(erase).toHaveBeenCalledTimes(2);
  expect(files.text(path)).toBeNull();
  expect(await storage.write(scope, "fresh", held)).toBe(true);
});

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

test("drops legacy Documents checkpoints including v73 and only superseded private formats", async () => {
  const documents = new MemoryPrivateFilesystem();
  const checkpoints = new MemoryPrivateFilesystem();
  const store = "/private/opensteer";
  documents.put(`${store}/personal-stream-v64/checkpoints.json`, "[]");
  documents.put(`${store}/personal-stream-v73/0123456789abcdef.json`, "old");
  documents.put(`${store}/personal-stream-v73/0123456789abcdef.json.new`, "half");
  documents.put(`${store}/personal-stream-v73/fences.json`, "{}");
  documents.put(`${store}/drafts-v3.json`, "draft");
  checkpoints.put(`${store}/personal-stream-v73/current.json`, "saved");
  await dropObsoleteCheckpoints(documents, "opensteer", 73, checkpoints);
  expect(await documents.listFiles(`${store}/personal-stream-v64`)).toEqual([]);
  expect(await documents.listFiles(`${store}/personal-stream-v73`)).toEqual([]);
  expect(documents.text(`${store}/drafts-v3.json`)).toBe("draft");
  expect(checkpoints.text(`${store}/personal-stream-v73/current.json`)).toBe("saved");
  await dropObsoleteCheckpoints(documents, "opensteer", 74, checkpoints);
  expect(await checkpoints.listFiles(`${store}/personal-stream-v73`)).toEqual([]);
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
  // Not the same as nothing saved: that would be written over.
  await expect(reopened.read(key("shell"))).rejects.toThrow("could not be read");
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
  await expect(storage.read(key("shell"))).rejects.toThrow("temporarily unreadable");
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

test.each(["its header", "all of it"] as const)(
  "a record is there again once %s can be read, and is never taken for a missing one",
  async (part) => {
    const fs = new MemoryPrivateFilesystem();
    await saved(fs);
    const read = fs.readFile.bind(fs);
    const failing = vi.spyOn(fs, "readFile").mockImplementation(async (path, maxBytes) => {
      if (!path.endsWith("fences.json")) throw new Error("The file is protected.");
      return read(path, maxBytes);
    });
    const storage = fileCheckpointStorage(fs, directory, signedIn("login-1"), {
      ...(part === "all of it" && {
        readHeader: async (path, maxHeaderBytes) => {
          const file = (await read(path, 2 * 1024 * 1024))!;
          return { prefix: file.subarray(0, maxHeaderBytes), size: file.byteLength };
        },
      }),
    });
    await expect(storage.read(key("shell"))).rejects.toThrow();
    expect(await storage.read(key("never saved"))).toBeNull();
    failing.mockRestore();
    expect(await storage.read(key("shell"))).toBe(record("shell"));
  },
);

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

function loginFixture(home: boolean) {
  const connection = testDeploymentConnection({ home });
  const id = connection.authority.document.deploymentId;
  const catalog = { load: vi.fn(async () => ({ deployments: [connection] })) };
  const oauth = {
    authorizationHeader: vi.fn<NativeOAuthManager["authorizationHeader"]>(),
    hostCredentialState: vi.fn<NativeOAuthManager["hostCredentialState"]>().mockReturnValue({
      connection,
      key: "home",
      detail: null,
      status: "signed-in",
    }),
    hostViewLoginId: vi.fn<NativeOAuthManager["hostViewLoginId"]>().mockReturnValue("login-1"),
    credentialStorageFailure: vi
      .fn<NativeOAuthManager["credentialStorageFailure"]>()
      .mockReturnValue(null),
  };
  const secureStore = new MemorySecureStore();
  const sessions = createPersonalSessionStore(
    createSecureRecordStore({ keyPrefix: "test", secureStore }),
  );
  const now = vi.fn(() => new Date("2026-09-16T00:00:00Z"));
  const label = personalSessionLabel({ catalog, oauth, sessions }, now);
  return { label: () => label(id), catalog, connection, id, oauth, secureStore, sessions, now };
}

test("a paired session survives the initial idle deadline but ends at absolute expiry or replacement", async () => {
  const { label, id, sessions, now, oauth, secureStore } = loginFixture(false);
  vi.spyOn(secureStore, "getItemAsync").mockRejectedValueOnce(new Error("locked"));
  const write = vi.spyOn(secureStore, "setItemAsync");
  expect(await label()).toEqual({ kind: "unknown" });
  expect(write).not.toHaveBeenCalled();
  expect(await label()).toEqual(session(null));
  const login = {
    deploymentId: id,
    expiresAt: "2026-09-15T00:00:00.000Z",
    absoluteExpiresAt: "2026-09-21T00:00:00.000Z",
    token: `${"A".repeat(43)}.${"B".repeat(43)}=`,
  };
  await sessions.save(login);
  const first = await label();
  expect(first.kind).toBe("held");
  expect(await label()).toEqual(first);
  await sessions.save(login);
  expect(await label()).not.toEqual(first);
  now.mockReturnValue(new Date(login.absoluteExpiresAt));
  expect(await label()).toEqual(session(null));
  expect(oauth.hostCredentialState).not.toHaveBeenCalled();
});

test("a Home uses its local OAuth login without refreshing or consulting the pairing store", async () => {
  const { label, oauth, connection, catalog, secureStore } = loginFixture(true);
  const read = vi.spyOn(secureStore, "getItemAsync");
  expect(await label()).toEqual(session("oauth|login-1"));
  expect(await label()).toEqual(session("oauth|login-1"));
  oauth.hostViewLoginId.mockReturnValue("login-2");
  expect(await label()).toEqual(session("oauth|login-2"));
  oauth.hostCredentialState.mockReturnValue({
    connection,
    key: "home",
    detail: null,
    status: "error",
  });
  oauth.credentialStorageFailure.mockReturnValueOnce(credentialStorageError(new Error("locked")));
  expect(await label()).toEqual({ kind: "unknown" });
  oauth.hostCredentialState.mockReturnValue({
    connection,
    key: "home",
    detail: null,
    status: "authorizing",
  });
  expect(await label()).toEqual({ kind: "unknown" });
  oauth.hostCredentialState.mockReturnValue({
    connection,
    key: "home",
    detail: null,
    status: "signed-out",
  });
  expect(await label()).toEqual(session(null));
  catalog.load.mockRejectedValueOnce(new Error("protected data unavailable"));
  expect(await label()).toEqual({ kind: "unknown" });
  expect(oauth.authorizationHeader).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

test("cold start scans bounded headers once and reads only the selected shell in full", async () => {
  const fs = new MemoryPrivateFilesystem();
  const writer = fileCheckpointStorage(fs, directory, signedIn("login"));
  for (let i = 0; i <= 64; i++) {
    const scope = i === 0 ? "shell" : `thread:${i}`;
    const raw = JSON.stringify([
      personalCacheFormat,
      deploymentId,
      "viewer",
      "e",
      scope,
      i === 0 ? null : String(i),
    ]);
    const body = JSON.stringify({ kind: i === 0 ? "shell" : "detail", scope: viewer, fence: 0 });
    await writer.write(raw, body, guard);
  }
  const readHeader = vi.fn(async (path: string, max: number) => {
    const bytes = new TextEncoder().encode(fs.text(path)!);
    return { prefix: bytes.subarray(0, max), size: bytes.length };
  });
  const list = vi.spyOn(fs, "listFiles");
  const read = vi.spyOn(fs, "readFile");
  const lookup = vi.fn(signedIn("login"));
  const storage = fileCheckpointStorage(fs, directory, lookup, { readHeader });
  const cache = createPersonalStreamCache(storage);
  expect(await cache.latestShell(deploymentId)).toMatchObject({ kind: "shell" });
  expect(await storage.list()).toHaveLength(65);
  expect(list).toHaveBeenCalledTimes(1);
  expect(readHeader).toHaveBeenCalledTimes(65);
  expect(readHeader.mock.calls.every(([, max]) => max === 4096)).toBe(true);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0]?.[0]).toBe(`${directory}/fences.json`);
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
