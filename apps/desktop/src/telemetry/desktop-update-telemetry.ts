import type {
  TelemetryEventPayload,
  TelemetryReleaseChannel,
} from "@opensteer/control-plane-protocol/telemetry";
import type { DesktopUpdateState } from "@opensteer/protocol/desktop";

export interface DesktopUpdateFailureReport {
  readonly reason: "downgrade" | "other" | "signature";
  readonly phase: "check" | "download";
}

export interface DesktopUpdateTelemetryHandle {
  detach(): void;
  reportFailure(failure: DesktopUpdateFailureReport): void;
}

/**
 * Observes desktop updater transitions and reports channel switches, update
 * availability/downloads (deduplicated per channel+version so periodic rechecks
 * don't repeat), and sanitized update failures (covering both manual and
 * background checks, downloads, signature failures, and downgrade refusals).
 */
export function attachDesktopUpdateTelemetry(options: {
  readonly initialState: DesktopUpdateState;
  readonly subscribe: (listener: (state: DesktopUpdateState) => void) => () => void;
  readonly setReleaseChannel: (channel: TelemetryReleaseChannel) => void;
  readonly record: (payload: TelemetryEventPayload) => void;
}): DesktopUpdateTelemetryHandle {
  let previousStatus = options.initialState.status;
  let currentChannel: TelemetryReleaseChannel = options.initialState.channel;
  const reportedAvailableVersions = new Set<string>();
  const reportedDownloadedVersions = new Set<string>();
  const reportedCheckFailureChannels = new Set<TelemetryReleaseChannel>();

  if (options.initialState.status === "available" && options.initialState.availableVersion) {
    reportedAvailableVersions.add(
      `${options.initialState.channel}:${options.initialState.availableVersion}`,
    );
  }
  if (options.initialState.status === "downloaded" && options.initialState.availableVersion) {
    reportedDownloadedVersions.add(
      `${options.initialState.channel}:${options.initialState.availableVersion}`,
    );
  }
  options.setReleaseChannel(currentChannel);

  const detach = options.subscribe((state) => {
    if (state.channel !== currentChannel) {
      currentChannel = state.channel;
      options.setReleaseChannel(state.channel);
      options.record({
        name: "update_event",
        properties: { action: "channel_changed", channel: state.channel },
      });
    }

    if (
      state.status === "idle" ||
      state.status === "up-to-date" ||
      state.status === "ahead" ||
      state.status === "available" ||
      state.status === "downloaded"
    ) {
      reportedCheckFailureChannels.delete(state.channel);
    }

    if (
      state.status === "available" ||
      (state.status === "downloading" && state.availableVersion !== null)
    ) {
      const versionKey = `${state.channel}:${state.availableVersion ?? ""}`;
      if (!reportedAvailableVersions.has(versionKey)) {
        reportedAvailableVersions.add(versionKey);
        options.record({
          name: "update_event",
          properties: { action: "available", channel: state.channel },
        });
      }
    } else if (state.status === "downloaded" && previousStatus !== "downloaded") {
      const versionKey = `${state.channel}:${state.availableVersion ?? ""}`;
      if (!reportedDownloadedVersions.has(versionKey)) {
        reportedDownloadedVersions.add(versionKey);
        options.record({
          name: "update_event",
          properties: { action: "downloaded", channel: state.channel },
        });
      }
    }

    previousStatus = state.status;
  });

  return {
    detach,
    reportFailure({ phase, reason }) {
      if (reason === "signature") {
        options.record({
          name: "runtime_error",
          properties: { component: "updater", code: "update_signature_failed" },
        });
        return;
      }
      if (reason === "downgrade") {
        options.record({
          name: "runtime_error",
          properties: { component: "updater", code: "update_downgrade_refused" },
        });
        return;
      }
      if (phase === "download") {
        options.record({
          name: "runtime_error",
          properties: { component: "updater", code: "update_download_failed" },
        });
        return;
      }
      if (!reportedCheckFailureChannels.has(currentChannel)) {
        reportedCheckFailureChannels.add(currentChannel);
        options.record({
          name: "runtime_error",
          properties: { component: "updater", code: "update_check_failed" },
        });
      }
    },
  };
}
