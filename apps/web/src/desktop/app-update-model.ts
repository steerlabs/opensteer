import type { DesktopUpdateMode, DesktopUpdateState } from "@opensteer/protocol/desktop";

/** Official download page when automatic self-update cannot complete. */
export const opensteerDownloadUrl = "https://opensteer.com/download";

export type DesktopUpdatePendingAction = DesktopUpdateMode | "channel";

export interface DesktopUpdateActivity {
  readonly state: DesktopUpdateState | null;
  readonly pending: DesktopUpdatePendingAction | null;
  readonly error: string | null;
}

export type DesktopAppUpdateCommand =
  "check" | "stage" | "install" | "switch-beta-install" | "open-download";

export interface DesktopAppUpdateControl {
  readonly label: string;
  readonly command: DesktopAppUpdateCommand | null;
  readonly busy: boolean;
}

export interface DesktopAppUpdateRemedy {
  readonly primary: DesktopAppUpdateControl;
  readonly fallback: { readonly label: string; readonly command: "open-download" } | null;
  readonly detail: string | null;
}

const downloadFallback = {
  label: "Download Opensteer",
  command: "open-download",
} as const;

/**
 * The single total projection for a Desktop app that needs an update.
 *
 * `primary` is always non-null (either an actionable command or a live busy
 * state), so no update-required surface can ever render as a dead end.
 */
export function desktopAppUpdateRemedy(activity: DesktopUpdateActivity): DesktopAppUpdateRemedy {
  const { state, pending, error } = activity;

  if (state === null) {
    if (pending !== null) {
      return {
        primary: { label: "Checking for updates…", command: null, busy: true },
        fallback: null,
        detail: null,
      };
    }
    return {
      primary: { label: "Check for updates", command: "check", busy: false },
      fallback: downloadFallback,
      detail: error,
    };
  }

  if (state.reservedBy === "remote") {
    return {
      primary: { label: "Updating…", command: null, busy: true },
      fallback: null,
      detail: "Another device is updating Opensteer on this computer.",
    };
  }

  if (pending === "channel") {
    return {
      primary: { label: "Switching to Beta…", command: null, busy: true },
      fallback: null,
      detail: null,
    };
  }

  const version = state.availableVersion ? ` ${state.availableVersion}` : "";

  switch (state.status) {
    case "checking":
      return {
        primary: { label: "Checking for updates…", command: null, busy: true },
        fallback: null,
        detail: null,
      };
    case "downloading":
      return {
        primary: {
          label: `Downloading update… ${state.downloadPercent ?? 0}%`,
          command: null,
          busy: true,
        },
        fallback: null,
        detail: null,
      };
    case "downloaded":
      if (pending === "install") {
        return {
          primary: { label: "Restarting to update…", command: null, busy: true },
          fallback: null,
          detail: null,
        };
      }
      return {
        primary: { label: "Restart to update", command: "install", busy: false },
        fallback: null,
        detail: error,
      };
    case "available":
      if (pending === "install" || pending === "stage") {
        return {
          primary: { label: "Downloading update…", command: null, busy: true },
          fallback: null,
          detail: null,
        };
      }
      return {
        primary: {
          label: version ? `Update to${version}` : "Update Opensteer",
          command: "install",
          busy: false,
        },
        fallback: null,
        detail: error,
      };
    case "idle":
      if (pending !== null) {
        return {
          primary: { label: "Checking for updates…", command: null, busy: true },
          fallback: null,
          detail: null,
        };
      }
      return {
        primary: { label: "Update Opensteer", command: "install", busy: false },
        fallback: null,
        detail: error,
      };
    case "error":
      if (pending !== null) {
        return {
          primary: {
            label: state.failed === "download" ? "Downloading update…" : "Checking for updates…",
            command: null,
            busy: true,
          },
          fallback: null,
          detail: null,
        };
      }
      return {
        primary: { label: "Try again", command: "install", busy: false },
        fallback: downloadFallback,
        detail:
          error ??
          (state.failed === "download"
            ? "Download failed. Try again."
            : "Couldn’t check for updates. Check your internet connection."),
      };
    case "up-to-date":
    case "ahead":
      if (pending !== null) {
        return {
          primary: { label: "Checking for updates…", command: null, busy: true },
          fallback: null,
          detail: null,
        };
      }
      if (state.channel === "stable") {
        return {
          primary: {
            label: "Switch to Beta & update",
            command: "switch-beta-install",
            busy: false,
          },
          fallback: downloadFallback,
          detail:
            error ??
            "No newer Stable release is available. You can switch to Beta to check for a newer build.",
        };
      }
      return {
        primary: { label: "Check again", command: "install", busy: false },
        fallback: downloadFallback,
        detail: error ?? "No newer Beta release was found yet.",
      };
    case "unavailable":
      return {
        primary: { label: "Download Opensteer", command: "open-download", busy: false },
        fallback: null,
        detail:
          state.unavailableReason === "outside-applications"
            ? "Move Opensteer to Applications to get automatic updates, or download the latest release."
            : "Automatic updates aren’t available for this copy. Download the latest release.",
      };
  }
}

/**
 * The update the last restart left uninstalled. It shows from launch, before
 * (or without) a successful check, until it is downloaded again, the download
 * fails, or a newer release replaces it.
 */
export function notAppliedUpdate(state: DesktopUpdateState): string | null {
  const missed = state.notAppliedVersion;
  if (!missed || (state.availableVersion && state.availableVersion !== missed)) return null;
  switch (state.status) {
    case "idle":
    case "checking":
    case "available":
      return missed;
    case "error":
      return state.failed === "check" ? missed : null;
    default:
      return null;
  }
}

/** A concise status that remains visible even if the update controls are folded away. */
export function desktopUpdateSummary({ state, error, pending }: DesktopUpdateActivity) {
  if (!state) return null;
  if (state.reservedBy === "remote") return { label: "Updating remotely", attention: true };
  if (error || state.status === "error" || notAppliedUpdate(state))
    return { label: "Needs attention", attention: true };
  switch (state.status) {
    case "available":
      return { label: "Update available", attention: true };
    case "downloading":
      return {
        label:
          state.downloadPercent == null ? "Downloading…" : `Downloading ${state.downloadPercent}%`,
        attention: true,
      };
    case "downloaded":
      return { label: "Restart to update", attention: true };
    case "unavailable":
      return { label: "Updates unavailable", attention: false };
    case "checking":
      return { label: "Checking…", attention: false };
    default:
      return {
        label:
          pending === "check"
            ? "Checking…"
            : state.status === "up-to-date"
              ? "Up to date"
              : state.currentVersion,
        attention: false,
      };
  }
}

export function desktopUpdateMessage(state: DesktopUpdateState): string {
  const channel = state.channel === "stable" ? "Stable" : "Beta";
  if (state.reservedBy === "remote") {
    return "Another device is updating Opensteer on this computer.";
  }
  const missed = notAppliedUpdate(state);
  if (missed) return `Update ${missed} didn't install. Try again.`;
  switch (state.status) {
    case "ahead":
      return `${channel} selected — you're on ${state.currentVersion}; latest is ${state.latestVersion}. Updates resume after ${channel} passes it.`;
    case "error":
      return state.failed === "download"
        ? "Download failed. Try again."
        : "Couldn't check for updates. Try again.";
    case "unavailable":
      return state.unavailableReason === "outside-applications"
        ? "Move Opensteer to Applications to enable automatic updates."
        : "Automatic updates unavailable for this copy.";
    case "checking":
      return "Checking for updates…";
    case "available":
      return `Update ${state.availableVersion} available.`;
    case "downloading":
      return `Downloading update… ${state.downloadPercent ?? 0}%`;
    case "downloaded":
      return "Restart to install the update.";
    case "up-to-date":
      return `${channel} selected. You're up to date.`;
    default:
      return `${channel} selected.`;
  }
}
