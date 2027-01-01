import { describe, expect, it } from "vitest";
import type { DeviceFacts } from "./device-facts.js";
import { computeSetupView } from "./setup-view.js";

describe("computeSetupView", () => {
  it.each(["web", "phone"] as const)(
    "keeps the guest's Cloud Computer and web setup without sending them to apps on %s",
    (viewer) => {
      const view = computeSetupView({
        homeKind: "cloud",
        guestComputer: true,
        viewer,
        harnesses: [],
        machines: [{ id: "cloud", name: "Cloud Computer", status: "online", isHome: true }],
      });
      const rows = view.sections.flatMap((section) => section.rows);
      expect(rows.map((row) => row.id)).toContain("ready-device:cloud");
      expect(rows.map((row) => row.target)).toEqual(
        expect.arrayContaining(["ai", "plugins", "connected-agents"]),
      );
      expect(rows.map((row) => row.title).join(" ")).not.toMatch(
        /Mac|phone|Android|Connect Chrome/iu,
      );
      expect(view.sections.every((section) => section.rows.length)).toBe(true);
    },
  );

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

  const askedWhenNeeded = (
    machines: readonly {
      readonly id: string;
      readonly name: string;
      readonly facts?: DeviceFacts;
      readonly status?: "online" | "offline";
    }[],
  ) =>
    computeSetupView({
      homeKind: "mac",
      viewer: "mac",
      harnesses: [{ id: "hin_claude", name: "Claude Code", ready: true }],
      machines: machines.map((machine) => ({
        platform: "macos",
        status: "online",
        isHome: false,
        ...machine,
      })),
    })
      .sections.find((section) => section.id === "askedWhenNeeded")!
      .rows.filter((row) => row.deviceId)
      .map((row) => [row.title, row.statusLabel]);

  it("says what is on in macOS, and that a task asks for the rest", () => {
    expect(
      askedWhenNeeded([
        {
          id: "mch_mac",
          name: "Studio Mac",
          facts: {
            permissions: {
              accessibility: "granted",
              "screen-recording": "granted",
              "full-disk-access": "denied",
            },
          },
        },
      ]),
    ).toEqual([
      ["Computer Use", "On"],
      ["Files and commands", "Asked when needed"],
    ]);
  });

  it("calls Computer Use on only once the Mac says both of its permissions are", () => {
    const computerUse = (facts?: DeviceFacts) =>
      askedWhenNeeded([{ id: "mch_mac", name: "Studio Mac", ...(facts ? { facts } : {}) }])[0];
    for (const facts of [
      { permissions: { accessibility: "granted", "screen-recording": "denied" } },
      { permissions: { accessibility: "granted", "screen-recording": "unknown" } },
      { permissions: { accessibility: "granted" } },
      undefined,
    ] as const)
      expect(computerUse(facts)).toEqual(["Computer Use", "Asked when needed"]);
  });

  it("keeps what an offline Mac last said, and names each Mac where there are several", () => {
    expect(
      askedWhenNeeded([
        {
          id: "mch_studio",
          name: "Studio Mac",
          status: "offline",
          facts: { permissions: { "full-disk-access": "granted" } },
        },
        { id: "mch_air", name: "MacBook Air" },
      ]),
    ).toEqual([
      ["Computer Use · Studio Mac", "Asked when needed"],
      ["Files and commands · Studio Mac", "On"],
      ["Computer Use · MacBook Air", "Asked when needed"],
      ["Files and commands · MacBook Air", "Asked when needed"],
    ]);
  });
});
