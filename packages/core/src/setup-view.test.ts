import { describe, expect, it } from "vitest";
import { computeSetupView } from "./setup-view.js";

describe("computeSetupView", () => {
  it("names the person's own computer that holds the Home by what it runs", () => {
    const homeRow = (platform: string) =>
      computeSetupView({
        homeKind: "mac",
        viewer: "web",
        harnesses: [],
        machines: [{ id: "mch_home", name: "Desk", platform, status: "online", isHome: true }],
      })
        .sections.find((section) => section.id === "ready")!
        .rows.find((row) => row.id === "ready-device:mch_home")?.detail;
    expect(homeRow("macos")).toBe("This Mac · Home");
    expect(homeRow("windows")).toBe("This PC · Home");
    expect(homeRow("linux")).toBe("This computer · Home");
  });

  it("computes the 5 sections for a Cloud Computer viewed from a phone", () => {
    const view = computeSetupView({
      homeKind: "cloud",
      viewer: "phone",
      harnesses: [{ id: "hin_claude", name: "Claude Code", ready: true }],
      machines: [
        {
          id: "mch_cloud",
          name: "Cloud Computer",
          platform: "linux",
          status: "online",
          isHome: true,
        },
      ],
      hasPhoneSession: true,
      chromeConnectedCount: 0,
      pluginCount: 0,
      messagingChannelCount: 0,
      connectedAgentCount: 0,
      automationCount: 0,
    });

    expect(view.sections.map((section) => section.id)).toEqual([
      "ready",
      "recommended",
      "moreWays",
      "moreDevices",
      "askedWhenNeeded",
    ]);

    const recommended = view.sections.find((section) => section.id === "recommended")!;
    expect(recommended.rows.map((row) => row.id)).toContain("rec-add-mac");
    expect(recommended.rows.find((row) => row.id === "rec-add-mac")?.locationNote).toBe(
      "On your Mac",
    );
    expect(recommended.rows.find((row) => row.id === "rec-chrome")?.locationNote).toBe(
      "On your Mac",
    );
    expect(recommended.rows.map((row) => row.id)).not.toContain("rec-phone");

    const moreWays = view.sections.find((section) => section.id === "moreWays")!;
    expect(moreWays.rows.find((row) => row.id === "more-passwords")?.locationNote).toBe(
      "Mac Home only",
    );
  });

  it("reflects persisted Mac permission states factually without a checklist", () => {
    const view = computeSetupView({
      homeKind: "mac",
      viewer: "mac",
      harnesses: [{ id: "hin_claude", name: "Claude Code", ready: true }],
      machines: [
        {
          id: "mch_mac",
          name: "Studio Mac",
          platform: "macos",
          status: "online",
          isHome: true,
          facts: {
            permissions: {
              accessibility: "granted",
              "screen-recording": "needs_restart",
              "full-disk-access": "denied",
            },
          },
        },
      ],
      chromeConnectedCount: 1,
      pluginCount: 2,
    });

    const asked = view.sections.find((section) => section.id === "askedWhenNeeded")!;
    expect(asked.subtitle).toContain("first time a task needs them");
    expect(asked.rows.find((row) => row.id === "perm:mch_mac:accessibility")?.statusLabel).toBe(
      "Allowed",
    );
    expect(asked.rows.find((row) => row.id === "perm:mch_mac:screen-recording")?.statusLabel).toBe(
      "Restart Opensteer",
    );
    expect(asked.rows.find((row) => row.id === "perm:mch_mac:full-disk-access")?.statusLabel).toBe(
      "Asked when needed",
    );
    expect(asked.rows.find((row) => row.id === "perm:mch_mac:accessibility")?.locationNote).toBe(
      null,
    );
  });
});
