import type {
  DesktopUpdateChannel,
  DesktopUpdateState,
  DesktopUpdateUnavailableReason,
} from "@opensteer/protocol/desktop";
import { describe, expect, it } from "vitest";
import {
  desktopAppUpdateRemedy,
  desktopUpdateMessage,
  desktopUpdateSummary,
  type DesktopUpdateActivity,
} from "./app-update-model.js";

const allStatuses: readonly DesktopUpdateState["status"][] = [
  "unavailable",
  "idle",
  "checking",
  "up-to-date",
  "ahead",
  "available",
  "downloading",
  "downloaded",
  "error",
];

const allChannels: readonly DesktopUpdateChannel[] = ["stable", "beta"];

function makeState(change: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    status: "idle",
    channel: "stable",
    latestVersion: null,
    currentVersion: "0.1.800",
    availableVersion: null,
    downloadPercent: null,
    failed: null,
    unavailableReason: null,
    ...change,
  };
}

describe("desktopUpdateSummary", () => {
  const summary = (change: Partial<DesktopUpdateState>) =>
    desktopUpdateSummary({ state: makeState(change), error: null, pending: null });
  it("reports the version until a check actually confirms it is current", () => {
    expect(summary({})).toEqual({ label: "0.1.800", attention: false });
    expect(summary({ status: "up-to-date" })).toEqual({ label: "Up to date", attention: false });
  });
  it("keeps missed, available, in-progress and failed updates visible", () => {
    expect(summary({ notAppliedVersion: "0.1.801" })?.attention).toBe(true);
    for (const status of ["available", "downloading", "downloaded", "error"] as const)
      expect(summary({ status })?.attention).toBe(true);
  });
});

describe("desktopAppUpdateRemedy invariant", () => {
  it("never returns a dead end (null primary or inert button) across every state", () => {
    const cases: DesktopUpdateActivity[] = [
      { state: null, pending: null, error: null },
      { state: null, pending: "check", error: null },
      { state: null, pending: null, error: "Read failed." },
    ];
    for (const status of allStatuses) {
      for (const channel of allChannels) {
        const failedVariants: Array<DesktopUpdateState["failed"]> =
          status === "error" ? ["check", "download"] : [null];
        const unavailableVariants: Array<DesktopUpdateUnavailableReason | null | undefined> =
          status === "unavailable" ? ["outside-applications", "unsupported", null] : [null];
        const reservedVariants: Array<DesktopUpdateState["reservedBy"]> = [null, "remote"];
        for (const failed of failedVariants) {
          for (const unavailableReason of unavailableVariants) {
            for (const reservedBy of reservedVariants) {
              cases.push({
                state: makeState({
                  status,
                  channel,
                  failed,
                  unavailableReason,
                  reservedBy,
                  availableVersion:
                    status === "available" || status === "downloading" || status === "downloaded"
                      ? "0.1.825"
                      : null,
                  downloadPercent: status === "downloading" ? 42 : null,
                }),
                pending: null,
                error: null,
              });
            }
          }
        }
      }
    }

    for (const activity of cases) {
      const remedy = desktopAppUpdateRemedy(activity);
      expect(remedy.primary, JSON.stringify(activity)).not.toBeNull();
      expect(remedy.primary.label.length, JSON.stringify(activity)).toBeGreaterThan(0);
      expect(remedy.primary.busy || remedy.primary.command !== null, JSON.stringify(activity)).toBe(
        true,
      );
    }
  });

  it("offers one-click Switch to Beta & update when up-to-date on Stable", () => {
    const stableUpToDate = desktopAppUpdateRemedy({
      state: makeState({ status: "up-to-date", channel: "stable" }),
      pending: null,
      error: null,
    });
    expect(stableUpToDate.primary).toEqual({
      label: "Switch to Beta & update",
      command: "switch-beta-install",
      busy: false,
    });
    expect(stableUpToDate.fallback).toEqual({
      label: "Download Opensteer",
      command: "open-download",
    });
    expect(stableUpToDate.detail).toContain("Beta");

    const betaUpToDate = desktopAppUpdateRemedy({
      state: makeState({ status: "up-to-date", channel: "beta" }),
      pending: null,
      error: null,
    });
    expect(betaUpToDate.primary).toEqual({
      label: "Check again",
      command: "install",
      busy: false,
    });
    expect(betaUpToDate.fallback?.command).toBe("open-download");
  });

  it("distinguishes outside-applications from unsupported unavailable installs", () => {
    const outsideApps = desktopAppUpdateRemedy({
      state: makeState({
        status: "unavailable",
        unavailableReason: "outside-applications",
      }),
      pending: null,
      error: null,
    });
    expect(outsideApps.primary).toEqual({
      label: "Download Opensteer",
      command: "open-download",
      busy: false,
    });
    expect(outsideApps.detail).toContain("Applications");

    const unsupported = desktopAppUpdateRemedy({
      state: makeState({
        status: "unavailable",
        unavailableReason: "unsupported",
      }),
      pending: null,
      error: null,
    });
    expect(unsupported.primary.command).toBe("open-download");
    expect(unsupported.detail).not.toContain("Applications");
    expect(
      desktopUpdateMessage(
        makeState({ status: "unavailable", unavailableReason: "outside-applications" }),
      ),
    ).toContain("Applications");
  });

  it("drives install from available and downloaded states cleanly", () => {
    expect(
      desktopAppUpdateRemedy({
        state: makeState({ status: "available", availableVersion: "0.1.825" }),
        pending: null,
        error: null,
      }).primary,
    ).toEqual({ label: "Update to 0.1.825", command: "install", busy: false });

    expect(
      desktopAppUpdateRemedy({
        state: makeState({ status: "downloaded", availableVersion: "0.1.825" }),
        pending: null,
        error: null,
      }).primary,
    ).toEqual({ label: "Restart to update", command: "install", busy: false });

    expect(
      desktopAppUpdateRemedy({
        state: makeState({ status: "downloaded", availableVersion: "0.1.825" }),
        pending: "install",
        error: null,
      }).primary,
    ).toEqual({ label: "Restarting to update…", command: null, busy: true });
  });
});
