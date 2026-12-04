import { markColors, type App } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  appCloudStatus,
  appCover,
  appFacts,
  appIsShared,
  appNeedsApiApproval,
  appOrigin,
  appServerControls,
  appStatus,
  appsSummary,
  filterApps,
} from "./app-presentation.js";
import { formatTimeAgo } from "./thread-list-model.js";

const at = "2026-12-04T12:00:00.000Z";
const now = new Date(at);
function app(change: Partial<App> = {}): App {
  return {
    appId: "app_10000000-0000-4000-8000-000000000001" as App["appId"],
    name: "Trip budget",
    kind: "html",
    state: "running",
    computerId: "runner_1" as App["computerId"],
    taskId: null,
    version: 1,
    server: null,
    createdAt: at,
    updatedAt: at,
    ...change,
  };
}
function server(state: App["state"], desiredState: "running" | "stopped"): App {
  return app({
    kind: "server",
    state,
    server: { desiredState, state, port: 51034, generation: 1, lastError: null },
  });
}
const hosted = (change: Partial<NonNullable<App["hosted"]>>): NonNullable<App["hosted"]> => ({
  deploymentId: "had_11111111-1111-4111-8111-111111111111" as NonNullable<
    App["hosted"]
  >["deploymentId"],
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
    expect(appStatus(app(), null)).toBeNull();
    expect(appStatus(app(), "rename")).toEqual({ label: "Renaming…", tone: "busy" });
    expect(appStatus(server("running", "running"), null)).toEqual({ label: "Running", tone: "ok" });
    expect(appStatus(server("offline", "running"), null)?.tone).toBe("warn");
    expect(appStatus(server("running", "running"), "stop")?.label).toBe("Stopping…");
  });

  it("offers Stop while a server is wanted running, and Start when it is not or it failed", () => {
    const controls = (value: App) => appServerControls(value);
    expect(controls(app())).toEqual({ start: false, stop: false });
    expect(controls(server("running", "running"))).toEqual({ start: false, stop: true });
    // Offline but wanted running: Stop still records the wish.
    expect(controls(server("offline", "running"))).toEqual({ start: false, stop: true });
    expect(controls(server("stopped", "stopped"))).toEqual({ start: true, stop: false });
    // Failing while wanted: Start tries again, Stop tells it to stay stopped.
    expect(controls(server("failed", "running"))).toEqual({ start: true, stop: true });
    expect(controls(server("failed", "stopped"))).toEqual({ start: true, stop: false });
  });

  it("calls a server shared only through a cloud copy", () => {
    expect(appIsShared(app({ shared: true }))).toBe(true);
    expect(appIsShared(app({ shared: false }))).toBe(false);
    expect(appIsShared({ ...server("running", "running"), shared: true })).toBe(false);
    expect(appIsShared({ ...server("running", "running"), shared: true, hosted: hosted({}) })).toBe(
      true,
    );
  });

  it("speaks of a cloud copy while a deploy runs, after one failed, or while only the person can open it", () => {
    const operation = { stage: "building" as const, sourceVersion: 2, startedAt: at };
    const failure = { stage: "starting" as const, sourceVersion: 2, message: "x", at };
    const cloud = (change: Partial<NonNullable<App["hosted"]>>, shared = false) =>
      appCloudStatus({ ...server("stopped", "stopped"), shared, hosted: hosted(change) });
    expect(appCloudStatus(app())).toBeNull();
    expect(cloud({})).toBeNull();
    expect(cloud({ live })).toEqual({ label: "Live in cloud", tone: "ok" });
    // Shared already says it is live.
    expect(cloud({ live }, true)).toBeNull();
    expect(cloud({ operation })?.label).toBe("Publishing…");
    expect(cloud({ live, operation }, true)?.label).toBe("Updating cloud copy…");
    expect(cloud({ failure })).toEqual({ label: "Cloud copy failed", tone: "bad" });
    expect(cloud({ live, failure })?.label).toBe("Cloud update failed");
  });

  it("lists the facts after the status: shared, where it stands in, its computer, when it changed", () => {
    expect(
      appFacts(app({ shared: true, updatedAt: "2026-12-04T10:00:00.000Z" }), {
        slots: ["home", "sidebar"],
        computer: "Mac mini",
        now,
      }),
    ).toEqual(["Shared", "Home & Sidebar", "Mac mini", "Updated 2h ago"]);
    expect(appFacts(app(), { slots: [], computer: null, now })).toEqual(["Updated just now"]);
    expect(appFacts(app({ updatedAt: "not a time" }), { slots: [], computer: null, now })).toEqual(
      [],
    );
  });

  it("asks for API approval only once a newer version waits for it", () => {
    expect(appNeedsApiApproval(app())).toBe(false);
    const grant = { access: "read" as const, approvedVersion: 1, stale: true };
    expect(appNeedsApiApproval(app({ apiGrant: grant }))).toBe(true);
    expect(appNeedsApiApproval(app({ apiGrant: { ...grant, stale: false } }))).toBe(false);
  });

  it("filters by what runs or is shared and by name, keeping the list's order", () => {
    const apps = [
      app({ name: "Trip budget", shared: true }),
      { ...server("running", "running"), name: "Ferry tracker" },
      { ...server("stopped", "stopped"), name: "Inventory sync" },
    ];
    const names = (list: readonly App[]) => list.map(({ name }) => name);
    expect(names(filterApps(apps, "all", ""))).toEqual([
      "Trip budget",
      "Ferry tracker",
      "Inventory sync",
    ]);
    // An HTML page's state reads "running", but it has no server to run.
    expect(names(filterApps(apps, "running", ""))).toEqual(["Ferry tracker"]);
    expect(names(filterApps(apps, "shared", ""))).toEqual(["Trip budget"]);
    expect(names(filterApps(apps, "all", "  SYNC "))).toEqual(["Inventory sync"]);
    expect(appsSummary(apps)).toEqual({ total: 3, running: 1 });
  });

  it("takes its chat's mark for a face, else a colour its id fixes for good", () => {
    expect(appCover(app(), { icon: "plane", color: "sky" })).toEqual({
      icon: "plane",
      color: "sky",
    });
    expect(appCover(server("running", "running"), null).icon).toBe("server");
    const first = appCover(app(), { icon: null, color: null });
    expect(first.icon).toBe("document");
    expect(markColors).toContain(first.color);
    expect(appCover(app(), null)).toEqual(first);
    const colors = new Set(
      Array.from(
        { length: 32 },
        (_, index) =>
          appCover(
            app({
              appId:
                `app_10000000-0000-4000-8000-${String(index).padStart(12, "0")}` as App["appId"],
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

  it("keeps an unnamed chat's icon empty, so a server's cover still shows a server", () => {
    const origin = appOrigin(thread(null, "sky"), "thr_1");
    expect(origin).toEqual({
      threadId: "thr_1",
      title: "Trip",
      mark: { icon: null, color: "sky" },
    });
    expect(appCover(server("running", "running"), origin!.mark)).toEqual({
      icon: "server",
      color: "sky",
    });
    expect(appCover(app(), appOrigin(thread("plane", null), "thr_1")!.mark).icon).toBe("plane");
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
