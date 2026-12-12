import { markColors, type AppAccessView, type AppHostedView, type RunnerId } from "@opensteer/core";
import type { PluginServerView, PluginSummaryView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  appCloudStatus,
  appCover,
  appFacts,
  appIsShared,
  appOrigin,
  appServerControls,
  appStatus,
  appsSummary,
  filterApps,
} from "./app-presentation.js";
import { formatTimeAgo } from "./thread-list-model.js";

const at = "2026-12-04T12:00:00.000Z";
const now = new Date(at);
const sharedAccess: AppAccessView = {
  available: true,
  entries: [
    {
      accessId: "acc_1",
      kind: "link",
      link: "https://share.example.test/acc_1",
      createdAt: at,
      grantedBy: { kind: "person" },
      lastUsedAt: null,
      expiresAt: null,
    },
  ],
};
const unsharedAccess: AppAccessView = { available: true, entries: [] };

interface PluginFixture extends Omit<PluginSummaryView, "server"> {
  readonly server: PluginServerView | null;
  readonly share: AppAccessView | null;
  readonly hosted: AppHostedView | null;
}

function plugin(change: Partial<PluginFixture> = {}): PluginFixture {
  return {
    id: "app_10000000-0000-4000-8000-000000000001",
    name: "Trip budget",
    slug: "trip-budget",
    icon: null,
    author: "agent",
    access: "all",
    activeVersion: "1",
    status: "ready",
    accounts: { required: 0, linked: 0 },
    version: 1,
    hasPage: true,
    taskId: null,
    server: null,
    share: unsharedAccess,
    hosted: null,
    updatedAt: at,
    ...change,
  };
}
function server(
  state: PluginServerView["state"],
  desiredState: PluginServerView["desiredState"],
): PluginFixture {
  return plugin({
    server: {
      computerId: "runner_1" as RunnerId,
      kind: "start",
      desiredState,
      state,
      lastError: null,
      secretCount: 0,
    },
  });
}
const hosted = (change: Partial<AppHostedView>): AppHostedView => ({
  deploymentId: "had_11111111-1111-4111-8111-111111111111" as AppHostedView["deploymentId"],
  url: "https://k3x9q2.apps.example.test",
  live: null,
  operation: null,
  failure: null,
  persistentData: false,
  envKeys: [],
  updatedAt: at,
  ...change,
});
const live = { sourceVersion: 1, deployedAt: at };

describe("app presentation", () => {
  it("says a server's state, an action under way before it, and nothing for an idle page", () => {
    expect(appStatus(plugin(), null)).toBeNull();
    expect(appStatus(plugin(), "open")).toEqual({ label: "Opening…", tone: "busy" });
    expect(appStatus(server("running", "running"), null)).toEqual({ label: "Running", tone: "ok" });
    expect(appStatus(server("offline", "running"), null)?.tone).toBe("warn");
    expect(appStatus(server("stopped", "stopped"), null)?.label).toBe("Stopped");
  });

  it("offers Stop while a server is wanted running, and Start when it is not or it failed", () => {
    const controls = (value: PluginFixture) => appServerControls(value);
    expect(controls(plugin())).toEqual({ start: false, stop: false });
    expect(controls(server("running", "running"))).toEqual({ start: false, stop: true });
    // Offline but wanted running: Stop still records the wish.
    expect(controls(server("offline", "running"))).toEqual({ start: false, stop: true });
    expect(controls(server("stopped", "stopped"))).toEqual({ start: true, stop: false });
    // Failing while wanted: Start tries again, Stop tells it to stay stopped.
    expect(controls(server("failed", "running"))).toEqual({ start: true, stop: true });
    expect(controls(server("failed", "stopped"))).toEqual({ start: true, stop: false });
  });

  it("calls a server shared only through a cloud copy", () => {
    expect(appIsShared(plugin({ share: sharedAccess }))).toBe(true);
    expect(appIsShared(plugin({ share: unsharedAccess }))).toBe(false);
    expect(appIsShared({ ...server("running", "running"), share: sharedAccess })).toBe(false);
    expect(
      appIsShared({
        ...server("running", "running"),
        share: sharedAccess,
        hosted: hosted({}),
      }),
    ).toBe(true);
  });

  it("speaks of a cloud copy while a deploy runs, after one failed, or while only the person can open it", () => {
    const operation = { stage: "building" as const, sourceVersion: 2, startedAt: at };
    const failure = { stage: "starting" as const, sourceVersion: 2, message: "x", at };
    const cloud = (change: Partial<AppHostedView>, shared = false) =>
      appCloudStatus({
        ...server("stopped", "stopped"),
        share: shared ? sharedAccess : unsharedAccess,
        hosted: hosted(change),
      });
    expect(appCloudStatus(plugin())).toBeNull();
    expect(cloud({})).toBeNull();
    expect(cloud({ live })).toEqual({ label: "Live in cloud", tone: "ok" });
    // Shared already says it is live.
    expect(cloud({ live }, true)).toBeNull();
    expect(cloud({ operation })?.label).toBe("Publishing…");
    expect(cloud({ live, operation }, true)?.label).toBe("Updating cloud copy…");
    expect(cloud({ failure })).toEqual({ label: "Cloud copy failed", tone: "bad" });
    expect(cloud({ live, failure })?.label).toBe("Cloud update failed");
  });

  it("lists the facts after the status: shared, its computer, when it changed", () => {
    expect(
      appFacts(plugin({ share: sharedAccess, updatedAt: "2026-12-04T10:00:00.000Z" }), {
        computer: "Mac mini",
        now,
      }),
    ).toEqual(["Shared", "Mac mini", "Updated 2h ago"]);
    expect(appFacts(plugin(), { computer: null, now })).toEqual(["Updated just now"]);
    expect(appFacts(plugin({ updatedAt: "not a time" }), { computer: null, now })).toEqual([]);
  });

  it("filters by what runs, keeping the list's order", () => {
    const plugins = [
      plugin({ name: "Trip budget", share: sharedAccess }),
      { ...server("running", "running"), name: "Ferry tracker" },
      { ...server("stopped", "stopped"), name: "Inventory sync" },
    ];
    const names = (list: readonly PluginFixture[]) => list.map(({ name }) => name);
    expect(names(filterApps(plugins, "all"))).toEqual([
      "Trip budget",
      "Ferry tracker",
      "Inventory sync",
    ]);
    // A static page has no server to run.
    expect(names(filterApps(plugins, "running"))).toEqual(["Ferry tracker"]);
    expect(appsSummary(plugins)).toEqual({ total: 3, running: 1 });
  });

  it("distinguishes unmarked apps by name even when they share a prefix", () => {
    const cover = (name: string) => appCover(plugin({ name }), null);
    expect(cover("Studio Notes")).toMatchObject({ initials: "SN" });
    expect(cover("Studio – Team Calendar")).toMatchObject({ initials: "SC" });
    expect(cover("  Équipe  ")).toMatchObject({ initials: "É" });
    expect(cover("🎧")).toMatchObject({ icon: "sparkles" });
  });

  it("takes its chat's mark for a face, else a colour its id fixes for good", () => {
    expect(appCover(plugin(), { icon: "plane", color: "sky" })).toEqual({
      icon: "plane",
      color: "sky",
    });
    expect(appCover(server("running", "running"), null)).toEqual(appCover(plugin(), null));
    const first = appCover(plugin(), { icon: null, color: null });
    expect(first).toMatchObject({ initials: "TB" });
    expect(markColors).toContain(first.color);
    expect(appCover(plugin(), null)).toEqual(first);
    const colors = new Set(
      Array.from(
        { length: 32 },
        (_, index) =>
          appCover(
            plugin({
              id: `app_10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
            }),
            null,
          ).color,
      ),
    );
    expect(colors.size).toBeGreaterThan(3);
  });
});

describe("appOrigin", () => {
  const thread = (icon: "plane" | null, color: "sky" | null) =>
    ({
      threads: [{ id: "thr_1", title: " Trip ", icon, color }],
      tasks: null,
      activeTasks: [],
    }) as unknown as Parameters<typeof appOrigin>[0];

  it("keeps the chat colour when the app falls back to its own initials", () => {
    const origin = appOrigin(thread(null, "sky"), "thr_1");
    expect(origin).toEqual({
      threadId: "thr_1",
      title: "Trip",
      mark: { icon: null, color: "sky" },
    });
    expect(appCover(server("running", "running"), origin!.mark)).toEqual({
      initials: "TB",
      color: "sky",
    });
    expect(appCover(plugin(), appOrigin(thread("plane", null), "thr_1")!.mark)).toMatchObject({
      icon: "plane",
    });
  });

  it("says nothing of a deleted chat, and an empty title for one not yet known", () => {
    expect(appOrigin(thread(null, null), null)).toBeNull();
    expect(appOrigin(thread(null, null), "thr_unknown")).toEqual({
      threadId: "thr_unknown",
      title: "",
      mark: { icon: null, color: null },
    });
  });
});

describe("formatTimeAgo", () => {
  it("says a past moment as a phrase, then as its date after a week", () => {
    expect(formatTimeAgo("2026-12-04T11:59:30.000Z", now)).toBe("just now");
    expect(formatTimeAgo("2026-12-04T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatTimeAgo("2026-12-01T12:00:00.000Z", now)).toBe("3d ago");
    expect(formatTimeAgo("2026-11-07T10:00:00.000Z", now)).toBe("Nov 7");
    expect(formatTimeAgo("not a time", now)).toBe("");
  });
});
