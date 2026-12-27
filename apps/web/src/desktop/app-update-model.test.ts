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

describe("a computer following Studio Mac", () => {
  const follows = {
    name: "Studio Mac",
    version: "0.1.825",
    relation: "behind",
    reachable: true,
  } as const;
  const message = (change: Partial<DesktopUpdateState>) =>
    desktopUpdateMessage(makeState({ follows, ...change }));
  const summary = (change: Partial<DesktopUpdateState>) =>
    desktopUpdateSummary({ state: makeState({ follows, ...change }), pending: null, error: null });

  it("describes the pinned release while it checks and downloads, then offers an idle install", () => {
    for (const status of ["idle", "checking", "available"] as const)
      expect(message({ status })).toBe("Getting 0.1.825 to match Studio Mac…");
    expect(summary({ status: "available" })).toEqual({ label: "Updating…", attention: false });
    expect(message({ status: "downloading" })).toBe("Downloading 0.1.825 to match Studio Mac…");
    expect(message({ status: "downloading", downloadPercent: 37 })).toBe(
      "Downloading 0.1.825 to match Studio Mac… 37%",
    );
    expect(message({ status: "downloaded" })).toBe(
      "Ready. Installs when you're not using Opensteer.",
    );
    expect(summary({ status: "downloaded" })?.label).toBe("Update ready");
  });

  it("uses the current relation even between checks, without guessing a missing version", () => {
    expect(message({ follows: { ...follows, relation: "matched" } })).toBe(
      "Up to date with Studio Mac.",
    );
    expect(message({ status: "up-to-date" })).toBe("Up to date with Studio Mac.");
    const ahead = { ...follows, version: "0.1.790", relation: "ahead" } as const;
    expect(message({ follows: ahead })).toBe(
      "Newer than Studio Mac (0.1.790). Update Studio Mac to keep your computers in step.",
    );
    expect(summary({ status: "ahead", follows: ahead })?.label).toBe("Newer than Studio Mac");
    expect(message({ follows: { ...follows, version: null, relation: "unknown" } })).toBe(
      "Getting Studio Mac's version…",
    );
  });

  it("explains a lost connection even when the last check said up to date", () => {
    const offline = { ...follows, reachable: false, relation: "matched" } as const;
    expect(message({ status: "up-to-date", follows: offline })).toBe(
      "Can't reach Studio Mac right now. Updates resume when it's back.",
    );
    expect(summary({ status: "error", follows: offline })?.label).toBe("Waiting to reconnect");
  });

  it("keeps a blocked computer on the main computer's release in every state and channel", () => {
    for (const status of allStatuses) {
      for (const channel of allChannels) {
        const remedy = desktopAppUpdateRemedy({
          state: makeState({ status, channel, follows }),
          pending: null,
          error: null,
        });
        expect(remedy.primary.command).not.toBe("switch-beta-install");
        if (status === "unavailable") continue; // A copy that cannot update itself keeps its own remedy.
        expect(remedy.fallback).toBeNull();
        if (status === "downloaded") {
          expect(remedy.primary).toEqual({
            label: "Restart to update",
            command: "install",
            busy: false,
          });
        } else if (status === "downloading") {
          expect(remedy.primary).toEqual({
            label: "Updating to match Studio Mac…",
            command: null,
            busy: true,
          });
        } else {
          expect(remedy.primary).toEqual({ label: "Try again", command: "check", busy: false });
          expect(remedy.detail).toBe("Getting Studio Mac's version…");
        }
      }
    }
  });

  it("retries the main computer's release after a failed download or install", () => {
    const failedDownload = desktopAppUpdateRemedy({
      state: makeState({ status: "error", failed: "download", follows }),
      pending: null,
      error: null,
    });
    expect(failedDownload.primary).toEqual({ label: "Try again", command: "stage", busy: false });
    expect(failedDownload.detail).toBe("The download didn't finish.");
    const unreachable = desktopAppUpdateRemedy({
      state: makeState({ status: "idle", follows: { ...follows, reachable: false } }),
      pending: null,
      error: null,
    });
    expect(unreachable.detail).toBe(
      "Can't reach Studio Mac right now. Updates resume when it's back.",
    );
  });

  it("prevents duplicate requests while a check or restart is in flight", () => {
    for (const pending of ["check", "install"] as const) {
      const status = pending === "check" ? "checking" : "downloaded";
      const result = desktopAppUpdateRemedy({
        state: makeState({ status, follows }),
        pending,
        error: null,
      });
      expect(result.primary).toMatchObject({ busy: true, command: null });
    }
  });
});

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

  it.each([
    ["check", "check"],
    ["download", "stage"],
  ] as const)("retries only the failed %s on a blocked computer", (failed, command) => {
    const { primary } = desktopAppUpdateRemedy({
      state: makeState({
        status: "error",
        failed,
        availableVersion: failed === "download" ? "0.1.825" : null,
      }),
      pending: null,
      error: null,
    });
    expect(primary).toEqual({ label: "Try again", command, busy: false });
  });

  it("offers the Beta switch on Stable and only rechecks an up-to-date Beta", () => {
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
      label: "Try again",
      command: "check",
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
    ).toEqual({ label: "Preparing update…", command: null, busy: true });
  });

  it("says a downloaded update did not install, rather than that it will by itself", () => {
    const state = makeState({
      status: "downloaded",
      availableVersion: "0.1.825",
      notAppliedVersion: "0.1.825",
    });
    expect(desktopUpdateMessage(state)).toBe(
      "Update 0.1.825 didn't install. Restart to try again.",
    );
  });

  it("says the app closes and reopens by itself while a restart is prepared, whoever asked", () => {
    const main = { name: "Studio Mac", version: "0.1.825", relation: "behind", reachable: true };
    for (const from of [undefined, main as NonNullable<DesktopUpdateState["follows"]>]) {
      const state = makeState({
        status: "downloaded",
        availableVersion: "0.1.825",
        preparing: true,
        ...(from ? { follows: from } : {}),
      });
      const activity = { state, pending: null, error: null };
      expect(desktopAppUpdateRemedy(activity)).toEqual({
        primary: { label: "Preparing update…", command: null, busy: true },
        fallback: null,
        detail: "Opensteer will close and reopen by itself.",
      });
      expect(desktopUpdateSummary(activity)?.label).toBe("Preparing update…");
      expect(desktopUpdateMessage(state)).toBe(
        "Preparing update… Opensteer will close and reopen by itself.",
      );
    }
  });
});
