import { EventEmitter } from "node:events";
import { DesktopUpdatesError, type DesktopUpdates } from "@opensteer/client/connections";
import { createId } from "@opensteer/core";
import type { DesktopUpdateStatus } from "@opensteer/protocol/maintenance";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DesktopUpdateFollower,
  type DesktopUpdateFollowerOptions,
} from "./desktop-update-follower.js";
import type { DesktopUpdateFollowRecord } from "./desktop-update-preference.js";

type Snapshot = ReturnType<DesktopUpdateFollowerOptions["access"]["snapshot"]>;
const id = createId("deployment");
const other = createId("deployment");
const standing = {
  here: "none",
  accountKnown: true,
  elsewhere: { deploymentId: id, name: "Office" },
} as const;
const remote: Snapshot = { mainComputer: standing, deployments: [] };
const target = { name: "Office", version: "2.0.0-insider", channel: "beta", reachable: true };
const state = {
  currentVersion: target.version,
  channel: "beta",
  status: "downloaded",
  latestVersion: "3.0.0-insider",
  availableVersion: "3.0.0-insider",
  failed: null,
  downloadPercent: null,
} as const;
const attached: DesktopUpdateStatus = { supported: true, state, revision: "1", operation: null };
const detached = { ...attached, state: null };

function failure(code: string, deploymentId = id): Snapshot {
  return {
    ...remote,
    deployments: [{ id: deploymentId, failure: { code, retryable: false, detail: "Refused" } }],
  };
}

function fixture(initial: Snapshot = remote, record: DesktopUpdateFollowRecord | null = null) {
  const shutdown = new AbortController();
  const events = new EventEmitter();
  const status = vi.fn<DesktopUpdates["status"]>().mockResolvedValue(attached);
  const deploymentUpdatesFor = vi.fn((_id: string) => ({ status }));
  // `follow` sees decisions; `waits` sees the holds before a main computer's version is read.
  const follow = vi.fn<DesktopUpdateFollowerOptions["updater"]["follow"]>();
  const waits = vi.fn<DesktopUpdateFollowerOptions["updater"]["follow"]>();
  const onInstallChange = vi.fn();
  const save = vi.fn(async (_record: DesktopUpdateFollowRecord | null) => undefined);
  const runnerStatus = vi
    .fn<DesktopUpdateFollowerOptions["localRunner"]["status"]>()
    .mockResolvedValue({ runner: { state: "running" } });
  let snapshot = initial;
  const follower = new DesktopUpdateFollower({
    updater: {
      follow: (leader) => (leader !== null && leader.version === null ? waits : follow)(leader),
    },
    access: {
      snapshot: () => snapshot,
      subscribe: (listener) => {
        events.on("access", listener);
        return () => events.off("access", listener);
      },
    },
    localRunner: {
      status: runnerStatus,
      subscribe: (listener) => {
        events.on("runner", listener);
        return () => events.off("runner", listener);
      },
    },
    powerMonitor: events,
    deploymentUpdatesFor,
    onInstallChange,
    record: { initial: record, save },
  });
  return {
    save,
    follower,
    events,
    status,
    deploymentUpdatesFor,
    follow,
    waits,
    runnerStatus,
    onInstallChange,
    shutdown,
    start: () => follower.start(shutdown.signal),
    publish(next: Snapshot) {
      snapshot = next;
      events.emit("access", next);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("whom it followed last time", () => {
  const record = {
    deploymentId: id,
    name: "Office",
    version: target.version,
    channel: "beta",
  } as const;

  it("saves whom it follows only when that changes", async () => {
    const h = fixture();
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.save).toHaveBeenLastCalledWith(record);
    const saves = h.save.mock.calls.length;
    await h.follower.refresh();
    expect(h.save).toHaveBeenCalledTimes(saves);
    h.publish({ ...remote, mainComputer: { ...standing, here: "main" } });
    expect(h.save).toHaveBeenLastCalledWith(null);
  });

  it("keeps the saved release through a restart instead of waiting again", async () => {
    const h = fixture(remote, record);
    h.status.mockRejectedValue(new DesktopUpdatesError("offline"));
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.waits).not.toHaveBeenCalled();
    expect(h.follow).toHaveBeenCalledExactlyOnceWith({ ...target, reachable: false });
    expect(h.save).not.toHaveBeenCalled();
  });

  it("waits again for a different main computer than the saved one", async () => {
    const h = fixture(remote, { ...record, deploymentId: other, name: "Old Mac" });
    h.status.mockReturnValue(new Promise(() => {}));
    h.start();
    expect(h.waits).toHaveBeenCalledExactlyOnceWith({
      ...target,
      version: null,
      channel: null,
      reachable: false,
    });
    expect(h.save).toHaveBeenLastCalledWith({
      deploymentId: id,
      name: "Office",
      version: null,
      channel: null,
    });
  });
});

describe("the account's main computer", () => {
  it("reads only when the main computer or a refusal changes, not on every list change", async () => {
    const h = fixture();
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.status).toHaveBeenCalledOnce();
    h.publish({ ...remote, deployments: [{ id: other, failure: null }] });
    h.publish({ ...remote });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.status).toHaveBeenCalledOnce();
    h.publish(failure("client-too-old"));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.status).toHaveBeenCalledTimes(2);
  });

  it("holds through unknown standings, including after a successful read", async () => {
    const h = fixture({ deployments: [] });
    h.start();
    h.publish({ ...remote, mainComputer: { ...standing, accountKnown: false } });
    h.publish({ ...remote, mainComputer: { ...standing, here: "unknown" } });
    await h.follower.refresh();
    expect(h.follow).not.toHaveBeenCalled();
    expect(h.status).not.toHaveBeenCalled();
    h.publish(remote);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.follow).toHaveBeenCalledExactlyOnceWith(target);
    h.publish({ deployments: [] });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(h.follow).toHaveBeenCalledOnce();
    expect(h.follower.allowsBackgroundInstall(target.version)).toBe(true);
    h.status.mockResolvedValueOnce(detached);
    h.publish(remote);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.follow).toHaveBeenLastCalledWith({ ...target, reachable: false });
  });

  it.each([
    { ...standing, here: "main" },
    { ...standing, elsewhere: null },
    { ...standing, elsewhere: { deploymentId: null, name: "Cloud" } },
  ] as const)("becomes independent when there is no other main computer %o", (mainComputer) => {
    const h = fixture({ ...remote, mainComputer });
    h.start();
    expect(h.follow).toHaveBeenCalledExactlyOnceWith(null);
    expect(h.status).not.toHaveBeenCalled();
    expect(h.follower.allowsBackgroundInstall("4.0.0")).toBe(true);
  });

  it("follows the installed version, never the leader's staged update", async () => {
    const h = fixture();
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.deploymentUpdatesFor).toHaveBeenCalledExactlyOnceWith(id);
    expect(h.follow).toHaveBeenCalledExactlyOnceWith(target);
    expect(h.follower.allowsBackgroundInstall(target.version)).toBe(true);
    expect(h.follower.allowsBackgroundInstall(state.availableVersion)).toBe(false);
  });

  it.each([
    { ...detached, supported: false },
    { ...attached, state: { ...state, status: "unavailable", unavailableReason: "unsupported" } },
  ] as const)("stops following an unsupported Home or development build %o", async (result) => {
    const h = fixture();
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    h.status.mockResolvedValueOnce(result).mockResolvedValueOnce(detached);
    await h.follower.refresh();
    await h.follower.refresh();
    expect(h.follow.mock.calls).toEqual([[target], [null]]);
    expect(h.follower.allowsBackgroundInstall("4.0.0")).toBe(true);
  });

  it("keeps the last release when detached, signed out or offline, but clears it when it can never read it", async () => {
    const h = fixture();
    h.status
      .mockResolvedValueOnce(detached)
      .mockRejectedValueOnce(new DesktopUpdatesError("unauthorized"));
    h.start();
    await h.follower.refresh();
    expect(h.follow).not.toHaveBeenCalled();
    await h.follower.refresh();
    expect(h.follow).toHaveBeenCalledExactlyOnceWith(target);
    h.status
      .mockResolvedValueOnce(detached)
      .mockRejectedValueOnce(new DesktopUpdatesError("unauthorized"))
      .mockRejectedValueOnce(new Error("Offline"))
      .mockRejectedValueOnce(new DesktopUpdatesError("forbidden"))
      .mockResolvedValueOnce(attached)
      .mockRejectedValueOnce(new DesktopUpdatesError("unsupported"));
    for (let index = 0; index < 3; ++index) {
      await h.follower.refresh();
      expect(h.follow).toHaveBeenLastCalledWith({ ...target, reachable: false });
    }
    await h.follower.refresh();
    expect(h.follow).toHaveBeenLastCalledWith(null);
    await h.follower.refresh();
    await h.follower.refresh();
    expect(h.follow).toHaveBeenLastCalledWith(null);
  });

  it("holds the updater the moment it learns of a main computer whose version it has yet to read", async () => {
    const h = fixture({ deployments: [] });
    h.status.mockRejectedValue(new Error("Offline"));
    h.start();
    expect(h.waits).not.toHaveBeenCalled();
    h.publish(remote);
    expect(h.waits).toHaveBeenCalledExactlyOnceWith({
      name: "Office",
      version: null,
      channel: null,
      reachable: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.follow).not.toHaveBeenCalled();
    h.status.mockResolvedValue(attached);
    await h.follower.refresh();
    expect(h.follow).toHaveBeenCalledExactlyOnceWith(target);
    h.publish({
      ...remote,
      mainComputer: { ...standing, elsewhere: { deploymentId: other, name: "Lab" } },
    });
    expect(h.waits).toHaveBeenLastCalledWith({
      name: "Lab",
      version: null,
      channel: null,
      reachable: false,
    });
  });

  it("is urgent when the account's list already found the main computer refusing this version", () => {
    const h = fixture({
      ...remote,
      unavailable: [{ deploymentId: id, reason: "client-too-old" }],
    });
    h.start();
    expect(h.follower.urgent()).toBe(true);
    h.publish({ ...remote, unavailable: [{ deploymentId: id, reason: "host-too-old" }] });
    expect(h.follower.urgent()).toBe(false);
    h.publish({ ...remote, unavailable: [{ deploymentId: other, reason: "client-too-old" }] });
    expect(h.follower.urgent()).toBe(false);
  });

  it("cancels a stale read and forgets the old release when the main computer changes", async () => {
    const h = fixture();
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    const late = Promise.withResolvers<DesktopUpdateStatus>();
    h.status.mockReturnValueOnce(late.promise).mockResolvedValueOnce(detached);
    const pending = h.follower.refresh();
    const signal = h.status.mock.calls.at(-1)?.[0]?.signal;
    h.publish({
      ...remote,
      mainComputer: { ...standing, elsewhere: { deploymentId: other, name: "Lab" } },
    });
    expect(signal?.aborted).toBe(true);
    expect(h.follower.allowsBackgroundInstall(target.version)).toBe(false);
    await pending;
    expect(h.deploymentUpdatesFor).toHaveBeenLastCalledWith(other);
    late.resolve(attached);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.follow).toHaveBeenCalledExactlyOnceWith(target);
    expect(h.follower.allowsBackgroundInstall(target.version)).toBe(false);
    h.onInstallChange.mockClear();
    await h.follower.refresh();
    expect(h.follow).toHaveBeenLastCalledWith({ ...target, name: "Lab" });
    expect(h.follower.allowsBackgroundInstall(target.version)).toBe(true);
    expect(h.onInstallChange).toHaveBeenCalledOnce();
  });
});

describe("refreshing the leader", () => {
  it("keeps one trailing automatic check without postponing it on every access change", async () => {
    const h = fixture();
    h.start();
    h.publish(remote);
    await vi.advanceTimersByTimeAsync(15_000);
    h.events.emit("resume");
    h.publish(remote);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(h.status).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.status).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.status).toHaveBeenCalledTimes(2);
    h.events.emit("resume");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.status).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3_510_000);
    expect(h.status).toHaveBeenCalledTimes(4);
  });

  it("coalesces forced checks during a read and waits for their single fresh answer", async () => {
    const h = fixture();
    const first = Promise.withResolvers<DesktopUpdateStatus>();
    h.status.mockReturnValueOnce(first.promise);
    h.start();
    h.publish(remote);
    const checks = [h.follower.refresh(), h.follower.refresh(), h.follower.refresh()];
    expect(h.status).toHaveBeenCalledOnce();
    first.resolve(detached);
    await Promise.all(checks);
    expect(h.follow).toHaveBeenCalledExactlyOnceWith(target);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.status).toHaveBeenCalledTimes(2);
  });

  it("refreshes on a runner reconnect to this Home, ignoring activity notifications", async () => {
    const h = fixture();
    h.start();
    await vi.advanceTimersByTimeAsync(30_000);
    h.events.emit("runner");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.runnerStatus).toHaveBeenLastCalledWith(id);
    h.runnerStatus.mockResolvedValueOnce({ runner: { state: "starting" } });
    h.events.emit("runner");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.status).toHaveBeenCalledOnce();
    h.events.emit("runner");
    await vi.advanceTimersByTimeAsync(0);
    h.events.emit("runner");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.status).toHaveBeenCalledTimes(2);
  });

  it.each(["client-too-old", "api-version-mismatch", "unsupported-version"])(
    "forces refreshes on entering and leaving a %s refusal by the leader",
    async (reason) => {
      const h = fixture(failure(reason, other));
      h.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.follower.urgent()).toBe(false);
      h.onInstallChange.mockClear();
      h.publish(failure(reason));
      expect(h.follower.urgent()).toBe(true);
      expect(h.follower.blockedDeploymentId).toBe(id);
      await vi.advanceTimersByTimeAsync(0);
      h.publish(failure(reason));
      expect(h.status).toHaveBeenCalledTimes(2);
      expect(h.onInstallChange).toHaveBeenCalledOnce();
      h.publish(failure("offline"));
      expect(h.follower.urgent()).toBe(false);
      expect(h.follower.blockedDeploymentId).toBeNull();
      expect(h.onInstallChange).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.status).toHaveBeenCalledTimes(3);
    },
  );

  it("bounds even an unresponsive status client and retries after a timeout", async () => {
    const h = fixture();
    h.start();
    await vi.advanceTimersByTimeAsync(0);
    const late = Promise.withResolvers<DesktopUpdateStatus>();
    h.status.mockReturnValueOnce(late.promise);
    const pending = h.follower.refresh();
    const signal = h.status.mock.calls.at(-1)?.[0]?.signal;
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
    expect(signal?.aborted).toBe(true);
    expect(h.follow).toHaveBeenLastCalledWith({ ...target, reachable: false });
    await h.follower.refresh();
    expect(h.follow).toHaveBeenLastCalledWith(target);
    late.resolve({ ...detached, supported: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.follow).toHaveBeenCalledTimes(3);
  });

  it("aborts reads, drops queued checks and detaches all triggers on shutdown", async () => {
    const h = fixture();
    const late = Promise.withResolvers<DesktopUpdateStatus>();
    h.status.mockReturnValueOnce(late.promise);
    h.start();
    h.publish(remote);
    const pending = h.follower.refresh();
    h.shutdown.abort();
    expect(h.status.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
    await pending;
    late.resolve(attached);
    expect(h.events.eventNames()).toEqual([]);
    await h.follower.refresh();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(h.status).toHaveBeenCalledOnce();
    expect(h.follow).not.toHaveBeenCalled();
  });
});
