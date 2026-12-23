import { createId } from "@opensteer/core";
import { expect, test } from "vitest";
import { memoryCheckpointStorage } from "../test-support/memory-checkpoint-storage.js";
import {
  createPersonalStreamCache,
  personalCacheFormat,
  preparePersonalCheckpoint,
  type PersonalStreamCheckpoint,
} from "./personal-stream-cache.js";

const deploymentId = createId("deployment");
const viewerId = createId("user");
const epoch = crypto.randomUUID();
const threadId = createId("thread");
const nodeId = createId("executionNode");
const identity = { deploymentId, viewerId, epoch, format: personalCacheFormat } as const;

function checkpoint(
  scopeKey: PersonalStreamCheckpoint["scope"]["scopeKey"],
  afterSequence: string,
) {
  return {
    scope: { ...identity, scopeKey },
    cursor: { deploymentId, viewerId, epoch, scopeKey, afterSequence },
    kind: "detail",
    state: { thread: { id: threadId } },
  } as unknown as PersonalStreamCheckpoint;
}

test("keeps one stored key per scope and removes a viewer's, a thread's and an old format's keys", async () => {
  const storage = memoryCheckpointStorage();
  storage.values.set(JSON.stringify([65, deploymentId, viewerId, epoch, "shell", null]), {
    value: "{}",
    savedAt: 0,
  });
  const cache = createPersonalStreamCache(storage);
  const other = createId("thread");
  await cache.commit(checkpoint(`thread:${threadId}`, "1"), () => true, 0);
  await cache.commit(checkpoint(`node:${nodeId}`, "2"), () => true, 0);
  await cache.commit(
    { ...checkpoint(`thread:${other}`, "3"), state: { thread: { id: other } } } as never,
    () => true,
    0,
  );
  await cache.commit(checkpoint(`thread:${threadId}`, "4"), () => true, 0);
  // The old format's blob is gone; each scope has exactly one key.
  expect(storage.values.size).toBe(3);
  expect(
    (await cache.load({ ...identity, scopeKey: `thread:${threadId}` }))?.cursor?.afterSequence,
  ).toBe("4");
  expect(
    (await cache.load({ ...identity, scopeKey: `node:${nodeId}` }))?.cursor?.afterSequence,
  ).toBe("2");
  await cache.removeThread(identity, threadId);
  expect(await cache.load({ ...identity, scopeKey: `node:${nodeId}` })).toBeNull();
  expect(await cache.load({ ...identity, scopeKey: `thread:${threadId}` })).toBeNull();
  expect(storage.values.size).toBe(1);
  await cache.removeViewer({ deploymentId, viewerId });
  expect(storage.values.size).toBe(0);
});

test("a write that fails midway leaves the previous checkpoint readable", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  await cache.commit(checkpoint(`thread:${threadId}`, "1"), () => true, 0);
  storage.write = async () => {
    throw new Error("The disk filled up.");
  };
  await expect(
    cache.commit(checkpoint(`thread:${threadId}`, "2"), () => true, 0),
  ).rejects.toThrow();
  expect(
    (await cache.load({ ...identity, scopeKey: `thread:${threadId}` }))?.cursor?.afterSequence,
  ).toBe("1");
  // Later work is not stuck behind the failure.
  await cache.removeViewer({ deploymentId, viewerId });
  expect(storage.values.size).toBe(0);
});

function shell(id = deploymentId, version = epoch) {
  const base = checkpoint("shell", "1");
  return {
    ...base,
    kind: "shell",
    scope: { ...base.scope, deploymentId: id, epoch: version },
    cursor: { ...base.cursor, deploymentId: id, epoch: version },
  } as PersonalStreamCheckpoint;
}

const phoneBudget = { entries: 64, bytes: 32 * 1024 * 1024 };

test("keeps 16 details and 8 MiB unless a larger budget is asked for", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const kept = shell();
  await cache.commit(kept, () => true, 0);
  const threads = Array.from({ length: 20 }, () => checkpoint(`thread:${createId("thread")}`, "1"));
  for (const detail of threads) await cache.commit(detail, () => true, 0);
  expect(storage.values.size).toBe(17);
  expect(await cache.latestShell(deploymentId)).toEqual({ ...kept, fence: 0 });
  expect(await cache.load(threads[3]!.scope)).toBeNull();
  expect(await cache.load(threads[4]!.scope)).toEqual(threads[4]);
});

test("keeps each Deployment's newest shell alongside the newest 64 details", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage, { detailBudget: phoneBudget });
  const first = shell();
  const second = shell(createId("deployment"));
  const replacement = shell(deploymentId, crypto.randomUUID());
  for (const item of [first, second, replacement]) await cache.commit(item, () => true, 0);
  const threads = Array.from({ length: 70 }, () => checkpoint(`thread:${createId("thread")}`, "1"));
  for (const detail of threads) await cache.commit(detail, () => true, 0);
  expect(storage.values.size).toBe(66);
  expect(await cache.latestShell(deploymentId)).toEqual({ ...replacement, fence: 0 });
  expect(await cache.latestShell(second.scope.deploymentId)).toEqual({ ...second, fence: 0 });
  expect(await cache.load(first.scope)).toBeNull();
  expect(await cache.load(threads[5]!.scope)).toBeNull();
  expect(await cache.load(threads[6]!.scope)).toEqual(threads[6]);
  expect(await cache.load(threads[69]!.scope)).toEqual(threads[69]);
});

test("keeps each Deployment's newest tabs apart from the details and from any one task", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const tabs = (id = deploymentId, version = epoch) =>
    ({
      scope: { ...identity, deploymentId: id, epoch: version, scopeKey: "tabs" },
      kind: "tabs",
      state: { closed: [] },
    }) as unknown as PersonalStreamCheckpoint;
  const old = tabs(deploymentId, crypto.randomUUID());
  const other = tabs(createId("deployment"));
  for (const item of [old, other, tabs(), shell()]) await cache.commit(item, () => true, 0);
  const details = Array.from({ length: 20 }, () => createId("thread"));
  for (const id of details) await cache.commit(checkpoint(`thread:${id}`, "1"), () => true, 0);
  await cache.removeThread(identity, details.at(-1)!);
  expect(await cache.load(tabs().scope)).toEqual(tabs());
  expect(await cache.load(other.scope)).toEqual(other);
  // One list per person and Deployment, whichever history of the Host it was last saved in.
  expect(await cache.load(old.scope)).toEqual(tabs());
  expect(await cache.latestShell(deploymentId)).toEqual({ ...shell(), fence: 0 });
  // Sixteen details less the one removed, two lists of tabs and one shell.
  expect(storage.values.size).toBe(18);
  await cache.removeViewer({ deploymentId, viewerId });
  expect([...storage.values.keys()].map((key) => (JSON.parse(key) as string[])[1])).toEqual([
    other.scope.deploymentId,
  ]);
});

test("a replacement shell wins even if both writes share a timestamp", async () => {
  const storage = memoryCheckpointStorage();
  const list = storage.list;
  storage.list = async () => (await list()).map((entry) => ({ ...entry, savedAt: 1 }));
  const cache = createPersonalStreamCache(storage);
  const replacement = shell(deploymentId, crypto.randomUUID());
  await cache.commit(shell(), () => true, 0);
  await cache.commit(replacement, () => true, 0);
  expect(await cache.latestShell(deploymentId)).toEqual({ ...replacement, fence: 0 });
});

test("limits details to 32 MiB across Deployments without charging for shells", async () => {
  const storage = memoryCheckpointStorage();
  // Report full-sized entries without repeatedly encoding 32 MiB of fixture data.
  const list = storage.list;
  storage.list = async () => (await list()).map((entry) => ({ ...entry, bytes: 1024 * 1024 }));
  const cache = createPersonalStreamCache(storage, { detailBudget: phoneBudget });
  const other = shell(createId("deployment"));
  await cache.commit(other, () => true, 0);
  const oldest = checkpoint(`thread:${threadId}`, "1");
  await cache.commit(oldest, () => true, 0);
  for (let i = 0; i < 32; i++) {
    const detail = checkpoint(`thread:${createId("thread")}`, "1");
    await cache.commit(
      { ...detail, scope: { ...detail.scope, deploymentId: other.scope.deploymentId } },
      () => true,
      0,
    );
  }
  expect(storage.values.size).toBe(33);
  expect(await cache.load(oldest.scope)).toBeNull();
  expect(await cache.latestShell(other.scope.deploymentId)).toEqual({ ...other, fence: 0 });
  await cache.commit(checkpoint(`thread:${threadId}`, "x".repeat(1024 * 1024)), () => true, 0);
  expect(await cache.load(oldest.scope)).toBeNull();
});

test("a clear in one process refuses another's later write and a fresh load of anything older", async () => {
  const storage = memoryCheckpointStorage();
  const first = createPersonalStreamCache(storage);
  const second = createPersonalStreamCache(storage);
  const viewer = { deploymentId, viewerId };
  const fence = await second.fence(viewer);
  await second.commit(checkpoint(`thread:${threadId}`, "1"), () => true, fence);
  await first.removeViewer(viewer);
  // The second renderer missed the sign-out and finishes a write afterwards.
  await second.commit(checkpoint(`thread:${threadId}`, "2"), () => true, fence);
  const fresh = createPersonalStreamCache(storage);
  expect(await fresh.load({ ...identity, scopeKey: `thread:${threadId}` })).toBeNull();
  expect(storage.values.size).toBe(0);
  // A record saved under an older fence is never handed out, even where it survived.
  await second.commit(
    checkpoint(`thread:${threadId}`, "3"),
    () => true,
    await second.fence(viewer),
  );
  await storage.clear(() => false, { deploymentId });
  expect(await fresh.load({ ...identity, scopeKey: `thread:${threadId}` })).toBeNull();
  // A writer that takes the fence after the clear writes again.
  await second.commit(
    checkpoint(`thread:${threadId}`, "4"),
    () => true,
    await second.fence(viewer),
  );
  expect(
    (await fresh.load({ ...identity, scopeKey: `thread:${threadId}` }))?.cursor?.afterSequence,
  ).toBe("4");
});

test("reads a saved detail and shell without waiting for a slow commit", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const detail = checkpoint(`thread:${threadId}`, "1");
  const shell = { ...checkpoint("shell", "1"), kind: "shell" } as PersonalStreamCheckpoint;
  await cache.commit(detail, () => true, 0);
  await cache.commit(shell, () => true, 0);
  const write = storage.write;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  storage.write = async (...args) => {
    started.resolve();
    await release.promise;
    return write(...args);
  };
  const committing = cache.commit(checkpoint(`thread:${threadId}`, "2"), () => true, 0);
  await started.promise;
  try {
    expect(await cache.load(detail.scope)).toEqual(detail);
    expect(await cache.latestShell(deploymentId)).toEqual({ ...shell, fence: 0 });
  } finally {
    release.resolve();
  }
  await committing;
  expect((await cache.load(detail.scope))?.cursor?.afterSequence).toBe("2");
});

test.each(["viewer", "deployment", "all"] as const)(
  "blocks a revoked %s's reads immediately while an unrelated write holds the queue",
  async (scope) => {
    const storage = memoryCheckpointStorage();
    const cache = createPersonalStreamCache(storage);
    const detail = checkpoint(`thread:${threadId}`, "1");
    const shell = { ...checkpoint("shell", "1"), kind: "shell" } as PersonalStreamCheckpoint;
    const other = {
      ...detail,
      scope: { ...detail.scope, deploymentId: createId("deployment") },
    };
    await cache.commit(detail, () => true, 0);
    await cache.commit(shell, () => true, 0);
    await cache.commit(other, () => true, 0);
    const write = storage.write;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    storage.write = async (...args) => {
      started.resolve();
      await release.promise;
      return write(...args);
    };
    const committing = cache.commit(other, () => true, 0);
    await started.promise;
    const purge =
      scope === "viewer"
        ? cache.removeViewer(identity)
        : scope === "deployment"
          ? cache.removeDeployment(deploymentId)
          : cache.clear();
    try {
      expect(await cache.load(detail.scope)).toBeNull();
      expect(await cache.latestShell(deploymentId)).toBeNull();
      expect(await cache.latestShell()).toBeNull();
      if (scope !== "all") expect(await cache.load(other.scope)).toEqual(other);
      expect(storage.values.size).toBe(3);
    } finally {
      release.resolve();
      await Promise.all([committing, purge]);
    }
  },
);

test("rejects reads that crossed a completed purge even if storage already returned the old fence", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const detail = checkpoint(`thread:${threadId}`, "1");
  const shell = { ...checkpoint("shell", "1"), kind: "shell" } as PersonalStreamCheckpoint;
  await cache.commit(detail, () => true, 0);
  await cache.commit(shell, () => true, 0);
  const oldFence = await storage.fences();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  storage.fences = async () => {
    if (++reads === 2) started.resolve();
    await release.promise;
    return oldFence;
  };
  const loading = cache.load(detail.scope);
  const latest = cache.latestShell(deploymentId);
  await started.promise;
  try {
    await cache.removeViewer(identity);
  } finally {
    release.resolve();
  }
  expect(await Promise.all([loading, latest])).toEqual([null, null]);
});

test("keeps a failed purge blocked until a successful purge covers its scope", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const detail = checkpoint(`thread:${threadId}`, "1");
  await cache.commit(detail, () => true, 0);
  const clear = storage.clear;
  storage.clear = async () => {
    throw new Error("Protected files are unavailable.");
  };
  await expect(cache.removeViewer(identity)).rejects.toThrow("unavailable");
  expect(await cache.load(detail.scope)).toBeNull();
  storage.clear = clear;
  await cache.removeDeployment(deploymentId);
  await cache.commit(detail, () => true, await cache.fence(identity));
  expect(await cache.load(detail.scope)).toEqual(detail);
});

test("refuses a prepared payload after its writer's fence was cleared", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const old = checkpoint(`thread:${threadId}`, "1");
  const fence = await cache.fence(identity);
  const prepared = preparePersonalCheckpoint(old, fence)!;
  await Promise.all([
    cache.removeViewer(identity),
    cache.commit(old, () => true, fence, undefined, prepared),
  ]);
  expect(await cache.load(old.scope)).toBeNull();
  expect(storage.values.size).toBe(0);
});

test("fence() returns -1 while a purge fails or races in flight", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const clear = storage.clear;
  storage.clear = async () => {
    throw new Error("Protected files unavailable.");
  };
  await expect(cache.removeDeployment(deploymentId)).rejects.toThrow("unavailable");
  expect(await cache.fence(identity)).toBe(-1);

  storage.clear = clear;
  await cache.removeDeployment(deploymentId);
  const fences = storage.fences;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  storage.fences = async () => {
    entered.resolve();
    await release.promise;
    return fences();
  };
  const pendingFence = cache.fence(identity);
  await entered.promise;
  const purging = cache.removeDeployment(deploymentId);
  release.resolve();
  expect(await pendingFence).toBe(-1);
  await purging;
  storage.fences = fences;
  expect(await cache.fence(identity)).toBeGreaterThanOrEqual(2);
});
