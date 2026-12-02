import type {
  TelemetryEventPayload,
  TelemetryReleaseChannel,
} from "@opensteer/control-plane-protocol/telemetry";
import type { DesktopUpdateState } from "@opensteer/protocol/desktop";
import { describe, expect, it, vi } from "vitest";
import { attachDesktopUpdateTelemetry } from "./desktop-update-telemetry.js";

function updateState(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    status: "idle",
    channel: "stable",
    currentVersion: "0.1.219",
    availableVersion: null,
    latestVersion: null,
    downloadPercent: null,
    failed: null,
    ...overrides,
  };
}

describe("attachDesktopUpdateTelemetry", () => {
  it("deduplicates repeated 4-hour available/check-failure cycles and reports background checks, signature, and downgrade failures", () => {
    const listeners = new Set<(next: DesktopUpdateState) => void>();
    const emit = (next: DesktopUpdateState) => {
      for (const listener of listeners) listener(next);
    };
    const setReleaseChannel = vi.fn<(channel: TelemetryReleaseChannel) => void>();
    const events: TelemetryEventPayload[] = [];

    const handle = attachDesktopUpdateTelemetry({
      initialState: updateState({ status: "available", availableVersion: "0.1.220" }),
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      setReleaseChannel,
      record: (payload) => events.push(payload),
    });

    expect(setReleaseChannel).toHaveBeenCalledWith("stable");

    // 4-hour rechecks finding the initially-known version must not re-emit `available`.
    emit(updateState({ status: "checking", availableVersion: "0.1.220" }));
    emit(updateState({ status: "available", availableVersion: "0.1.220" }));
    // A newer version emits once.
    emit(updateState({ status: "available", availableVersion: "0.1.221" }));
    emit(updateState({ status: "checking", availableVersion: "0.1.221" }));
    emit(updateState({ status: "available", availableVersion: "0.1.221" }));

    // Background check failures (no state.status === "error" transition!) emit once per channel until a check succeeds.
    handle.reportFailure({ reason: "other", phase: "check" });
    handle.reportFailure({ reason: "other", phase: "check" });
    // Successful check resets dedup so a later outage reports again.
    emit(updateState({ status: "up-to-date" }));
    handle.reportFailure({ reason: "other", phase: "check" });

    // Background signature failure does not swallow a subsequent unrelated manual download failure.
    handle.reportFailure({ reason: "signature", phase: "check" });
    handle.reportFailure({ reason: "other", phase: "download" });

    // Channel switch + downgrade refusal + download completion.
    emit(updateState({ status: "downloading", channel: "beta" }));
    handle.reportFailure({ reason: "downgrade", phase: "download" });
    emit(updateState({ status: "downloaded", channel: "beta" }));

    expect(setReleaseChannel).toHaveBeenLastCalledWith("beta");
    expect(events).toEqual([
      { name: "update_event", properties: { action: "available", channel: "stable" } },
      { name: "runtime_error", properties: { component: "updater", code: "update_check_failed" } },
      { name: "runtime_error", properties: { component: "updater", code: "update_check_failed" } },
      {
        name: "runtime_error",
        properties: { component: "updater", code: "update_signature_failed" },
      },
      {
        name: "runtime_error",
        properties: { component: "updater", code: "update_download_failed" },
      },
      { name: "update_event", properties: { action: "channel_changed", channel: "beta" } },
      {
        name: "runtime_error",
        properties: { component: "updater", code: "update_downgrade_refused" },
      },
      { name: "update_event", properties: { action: "downloaded", channel: "beta" } },
    ]);

    handle.detach();
  });
});
