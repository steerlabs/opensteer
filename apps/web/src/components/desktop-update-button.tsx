import { useEffect, type CSSProperties } from "react";
import type { DesktopUpdateState, DesktopUpdatesBridge } from "@opensteer/protocol/desktop";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import {
  runDesktopUpdate,
  subscribeUpdateDownloaded,
  useDesktopUpdateActivity,
} from "../desktop/update-store.js";
import { useDesktopUpdatesBridge } from "./app-update.js";
import { Icon } from "./icon.js";
import { useToast } from "./toast.js";

/** What the place row offers for an update, or null while there is nothing to do. */
export function desktopUpdateButton(state: DesktopUpdateState): {
  readonly label: string;
  readonly action: "stage" | "install" | null;
  readonly tone: "quiet" | "ready" | "danger";
  readonly icon: "download" | "arrow-up" | "alert-circle";
  readonly progress: number | null;
} | null {
  if (state.reservedBy === "remote") {
    return {
      label: "Updating…",
      action: null,
      tone: "quiet",
      icon: "download",
      progress: state.status === "downloading" ? (state.downloadPercent ?? 0) : null,
    };
  }
  const version = state.availableVersion ? ` ${state.availableVersion}` : "";
  switch (state.status) {
    case "available":
      return {
        label: `Download update${version}`,
        action: "stage",
        tone: "quiet",
        icon: "download",
        progress: null,
      };
    case "downloading": {
      const percent = state.downloadPercent ?? 0;
      return {
        label: `Downloading update… ${percent}%`,
        action: null,
        tone: "quiet",
        icon: "download",
        progress: percent,
      };
    }
    case "downloaded":
      return {
        label: `Restart to update${version}`,
        action: "install",
        tone: "ready",
        icon: "arrow-up",
        progress: null,
      };
    case "error":
      return state.failed === "download"
        ? {
            label: "Update failed. Try again",
            action: "stage",
            tone: "danger",
            icon: "alert-circle",
            progress: null,
          }
        : null;
    default:
      return null;
  }
}

/** Mounted for the app's life, so a sidebar hidden mid-download still confirms it. */
export function DesktopUpdateFeedback({
  bridge,
}: {
  readonly bridge?: DesktopUpdatesBridge | null | undefined;
} = {}) {
  const toast = useToast();
  const resolved = bridge !== undefined ? bridge : (desktopBridge()?.updates ?? null);
  useEffect(
    () =>
      resolved
        ? subscribeUpdateDownloaded(
            () => toast.success("Update downloaded. Restart to install it."),
            resolved,
          )
        : undefined,
    [resolved, toast],
  );
  return null;
}

/**
 * A small mark inside the place row: an update is housekeeping, so it waits
 * there in the row's own ink and only the ready restart takes the ember. Its
 * name shows beside it on hover and focus instead of taking a row of its own.
 */
export function DesktopUpdateButton() {
  const bridge = useDesktopUpdatesBridge();
  const activity = useDesktopUpdateActivity(bridge);
  const update = activity.state;
  const button = update && bridge ? desktopUpdateButton(update) : null;
  if (!button || !bridge) return null;
  const busy = button.action === null || activity.pending !== null;
  const { action, progress } = button;
  return (
    <button
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      aria-label={button.label}
      className={`sidebar__update sidebar__update--${button.tone}`}
      onClick={() => {
        if (!busy && action) void runDesktopUpdate(action, bridge).catch(() => undefined);
      }}
      type="button"
    >
      {progress === null ? (
        <Icon name={button.icon} />
      ) : (
        <svg
          aria-hidden
          className="sidebar__update-ring"
          style={{ "--progress": progress } as CSSProperties}
          viewBox="0 0 16 16"
        >
          <circle cx="8" cy="8" pathLength="100" r="6" />
          <circle cx="8" cy="8" pathLength="100" r="6" />
        </svg>
      )}
      <span aria-hidden className="sidebar__update-tip">
        {button.label}
      </span>
    </button>
  );
}
