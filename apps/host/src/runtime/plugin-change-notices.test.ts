import type { UserId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPluginChangeNotices,
  pluginDataNoticeWindowMs,
  type PluginChangeTargets,
} from "./plugin-change-notices.js";

const viewer = "usr_1" as UserId;

function targets(overrides: Partial<PluginChangeTargets> = {}) {
  return {
    send: vi.fn(),
    tabs: vi.fn(),
    announce: vi.fn(),
    viewers: vi.fn(async () => [viewer]),
    ...overrides,
  } satisfies PluginChangeTargets;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("plugin change notices", () => {
  it("lets shutdown wait for a lookup already started, and starts none after", async () => {
    let answer!: (viewers: readonly UserId[]) => void;
    const lookup = vi.fn(
      () =>
        new Promise<readonly UserId[]>((resolve) => {
          answer = resolve;
        }),
    );
    const to = targets({ viewers: lookup });
    const notices = createPluginChangeNotices(to);
    notices.notify({ runnerId: "run_1" });
    let closed = false;
    const closing = notices.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    notices.notify({ runnerId: "run_2" });
    answer([viewer]);
    await closing;
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(to.announce).toHaveBeenCalledTimes(1);
    expect(to.announce).toHaveBeenCalledWith("plugin");
  });

  it("tells each viewer a database lookup names", async () => {
    const to = targets();
    const notices = createPluginChangeNotices(to);
    notices.notify({ runnerId: "run_1" }, { categories: ["schedules"] });
    await notices.close();
    expect(to.viewers).toHaveBeenCalledWith({ runnerId: "run_1" });
    expect(to.announce).toHaveBeenCalledWith("plugin-schedules");
    expect(to.send).not.toHaveBeenCalled();
  });

  it("never throws into the change that caused it when the lookup fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const to = targets({ viewers: () => Promise.reject(new Error("offline")) });
    const notices = createPluginChangeNotices(to);
    expect(() => notices.notify({ requestId: "req_1" })).not.toThrow();
    await notices.close();
    expect(to.send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("Plugin change notice failed", expect.any(Error));
    warn.mockRestore();
  });

  it("sends named changes to the owner and refreshes the tabs of changed records", () => {
    const to = targets();
    const notices = createPluginChangeNotices(to);
    notices.pluginChanged(viewer, { pluginIds: ["app_1"], viewPluginIds: ["app_1"] });
    expect(to.send).toHaveBeenCalledWith(viewer, {
      type: "host.plugins-changed",
      pluginIds: ["app_1"],
      viewPluginIds: ["app_1"],
    });
    expect(to.tabs).toHaveBeenCalledWith(["app_1"]);
    expect(to.announce).toHaveBeenCalledWith("tab");
    expect(to.announce).not.toHaveBeenCalledWith("plugin");
  });

  it("rereads everything only for a change that names nothing", () => {
    const to = targets();
    const notices = createPluginChangeNotices(to);
    notices.pluginChanged(viewer, {});
    expect(to.send).not.toHaveBeenCalled();
    expect(to.tabs).toHaveBeenCalledWith([]);
    expect(to.announce).toHaveBeenCalledWith("plugin");
  });

  it("coalesces data notices per plugin on the trailing edge, touching no tab or record", () => {
    vi.useFakeTimers();
    const to = targets();
    const notices = createPluginChangeNotices(to);
    const page = vi.fn();
    const release = notices.observeData("app_1", page);
    const other = vi.fn();
    notices.observeData("app_2", other);
    // 100 calls over one second: one notice per window, never more than five.
    for (let index = 0; index < 100; index += 1) {
      notices.dataChanged(viewer, "app_1");
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(pluginDataNoticeWindowMs);
    expect(page.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(page.mock.calls.length).toBeLessThanOrEqual(5);
    expect(to.send).toHaveBeenCalledTimes(page.mock.calls.length);
    expect(to.send).toHaveBeenLastCalledWith(viewer, {
      type: "host.plugins-changed",
      dataPluginIds: ["app_1"],
    });
    expect(other).not.toHaveBeenCalled();
    expect(to.tabs).not.toHaveBeenCalled();
    expect(to.announce).not.toHaveBeenCalled();

    release();
    notices.dataChanged(viewer, "app_1");
    vi.advanceTimersByTime(pluginDataNoticeWindowMs);
    expect(page.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it("sends the first data notice only after its window, and drops it on close", async () => {
    vi.useFakeTimers();
    const to = targets();
    const notices = createPluginChangeNotices(to);
    notices.dataChanged(viewer, "app_1");
    vi.advanceTimersByTime(pluginDataNoticeWindowMs - 1);
    expect(to.send).not.toHaveBeenCalled();
    await notices.close();
    vi.advanceTimersByTime(pluginDataNoticeWindowMs);
    expect(to.send).not.toHaveBeenCalled();
  });

  it("keeps notifying when one observer throws", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const to = targets();
    const notices = createPluginChangeNotices(to);
    notices.observeData("app_1", () => {
      throw new Error("closed page");
    });
    const second = vi.fn();
    notices.observeData("app_1", second);
    notices.dataChanged(viewer, "app_1");
    vi.advanceTimersByTime(pluginDataNoticeWindowMs);
    expect(second).toHaveBeenCalledTimes(1);
    expect(to.send).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
