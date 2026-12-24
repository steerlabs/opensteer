import { DeviceIdSchema, markColors } from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  appCover,
  appFacts,
  appOrigin,
  appServerControls,
  appStatus,
  type PluginServerInstallationDesiredState,
  type PluginServerInstallationState,
} from "./app-presentation.js";
import { formatTimeAgo } from "./thread-list-model.js";

const at = "2026-12-04T12:00:00.000Z";
const now = new Date(at);
function plugin(change: Partial<PluginSummaryView> = {}): PluginSummaryView {
  return {
    id: "app_10000000-0000-4000-8000-000000000001",
    name: "Trip budget",
    slug: "trip_budget",
    description: null,
    iconRef: null,
    origin: { kind: "agent" },
    author: "agent",
    version: 1,
    chosenVersion: 1,
    decision: "allow",
    accounts: [],
    server: null,
    update: null,
    hasPage: true,
    shared: false,
    taskId: null,
    updatedAt: at,
    ...change,
  };
}

function server(
  state: PluginServerInstallationState,
  desiredState: PluginServerInstallationDesiredState,
): PluginSummaryView {
  return plugin({
    server: {
      kind: "start",
      app: null,
      platforms: null,
      multiple: false,
      secretCount: 0,
      installations: [
        {
          deviceId: DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
          name: "Mac mini",
          version: 1,
          state,
          desiredState,
          lastError: null,
          permissions: [],
          channel: null,
          refusal: null,
        },
      ],
    },
  });
}
describe("app presentation", () => {
  it("says a server's state, an action under way before it, and nothing for an idle page", () => {
    expect(appStatus(plugin(), null)).toBeNull();
    expect(appStatus(plugin(), "open")).toEqual({ label: "Opening…", tone: "busy" });
    expect(appStatus(server("running", "running"), null)).toEqual({ label: "Running", tone: "ok" });
    expect(appStatus(server("offline", "running"), null)?.tone).toBe("warn");
    expect(appStatus(server("stopped", "stopped"), null)?.label).toBe("Stopped");
  });

  it("offers Stop while a server is wanted running, and Start when it is not or it failed", () => {
    const controls = (value: PluginSummaryView) =>
      appServerControls({ server: value.server?.installations[0] ?? null });
    expect(controls(plugin())).toEqual({ start: false, stop: false });
    expect(controls(server("running", "running"))).toEqual({ start: false, stop: true });
    // Offline but wanted running: Stop still records the wish.
    expect(controls(server("offline", "running"))).toEqual({ start: false, stop: true });
    expect(controls(server("stopped", "stopped"))).toEqual({ start: true, stop: false });
    // Failing while wanted: Start tries again, Stop tells it to stay stopped.
    expect(controls(server("failed", "running"))).toEqual({ start: true, stop: true });
    expect(controls(server("failed", "stopped"))).toEqual({ start: true, stop: false });
  });

  it("lists the facts after the status: shared, its computer, when it changed", () => {
    expect(
      appFacts(plugin({ shared: true, updatedAt: "2026-12-04T10:00:00.000Z" }), {
        computer: "Mac mini",
        now,
      }),
    ).toEqual(["Shared", "Mac mini", "Updated 2h ago"]);
    expect(appFacts(plugin(), { computer: null, now })).toEqual(["Updated just now"]);
    expect(appFacts(plugin({ updatedAt: "not a time" }), { computer: null, now })).toEqual([]);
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
