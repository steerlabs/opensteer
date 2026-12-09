import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { desktopBridgeChannels } from "./desktop-bridge-channels.js";
import {
  DesktopSystemUiRequiredError,
  desktopBridgeChannelTiers,
  desktopBridgeTier,
} from "./desktop-bridge-tiers.js";

describe("desktop bridge tiers", () => {
  it("classifies every channel, and nothing that is not one", () => {
    // A missing or extra key is also a type error (`satisfies` in the table).
    expect(Object.keys(desktopBridgeChannelTiers).sort()).toEqual(
      Object.keys(desktopBridgeChannels).sort(),
    );
    for (const tier of Object.values(desktopBridgeChannelTiers))
      expect(["home", "system"]).toContain(tier);
  });

  it("reaches main from the preload only through classified channels", async () => {
    const source = await readFile(path.join(import.meta.dirname, "..", "preload.ts"), "utf8");
    // Every IPC call and every call of the preload's own invoke helpers names its channel.
    const calls = [
      ...source.matchAll(/ipcRenderer\.(\w+)\(\s*([^,)\s]+)/gu),
      ...source.matchAll(/\binvoke\w*(?:<[^>(]*>)?\(\s*([^,)\s]+)/gu),
    ];
    expect(calls.length).toBeGreaterThan(100);
    const channels = new Set<string>();
    for (const call of calls) {
      const argument = call.at(-1)!;
      // The helpers' own declarations, and their forwarding of the channel they were given.
      if (argument === "channel" || argument === "channel:") continue;
      const name = /^desktopBridgeChannels\.(\w+)$/u.exec(argument)?.[1];
      expect(name, call[0]).toBeDefined();
      expect(Object.keys(desktopBridgeChannelTiers), call[0]).toContain(name);
      channels.add(name!);
    }
    // The renderer can reach every channel it may be asked to; none is left out of the scan.
    expect(channels.has("openStandardUi")).toBe(true);
    expect(channels.has("signIn")).toBe(true);
  });

  it("names home what any UI for the Home needs, and system what the Home cannot do", () => {
    for (const name of [
      "openHostWebSocket",
      "sendHostWebSocket",
      "closeHostWebSocket",
      "openHostMediaPort",
      "cancelHostRequest",
      "getDeploymentAccessSnapshot",
      "getLocalExecutionStatus",
      "browserPresent",
      "showNotification",
      "getDownloads",
      "dictationStart",
      "openExternalUrl",
      "openInChrome",
      "writeViewerClipboard",
      "pickFolder",
      "recordTelemetry",
      "openStandardUi",
    ] as const)
      expect(desktopBridgeChannelTiers[name], name).toBe("home");
    for (const name of [
      "signIn",
      "signOut",
      "reauthorize",
      "select",
      "addDirect",
      "connectPrivate",
      "createPersonalDeployment",
      "addThisMac",
      "restoreHere",
      "provePresence",
      "setUpDevice",
      "bindDeviceSession",
      "openPasswords",
      "passkeyPresent",
      "personalStartFresh",
      "requestComputerUsePermissions",
      "requestFullDiskAccess",
      "dismissDeviceAsk",
      "openComputerAppSetup",
      "agentPhoneAdbOpen",
      "chooseUsbDevice",
      "iphoneSetupBegin",
      "cloudComputerAct",
      "downloadUpdate",
      "deploymentUpdateRequest",
      "tailscaleShare",
      "receiveLoopbackAuthCallback",
      "openIntegrationAuthorization",
      "dismissMcpAuthorization",
      "setTelemetryEnabled",
      "relaunchApp",
    ] as const)
      expect(desktopBridgeChannelTiers[name], name).toBe("system");
  });

  it("reads a channel by its wire name, and an unknown one as system", () => {
    expect(desktopBridgeTier(desktopBridgeChannels.openHostWebSocket)).toBe("home");
    expect(desktopBridgeTier(desktopBridgeChannels.signIn)).toBe("system");
    expect(desktopBridgeTier("opensteer.desktop.not-a-channel")).toBe("system");
    expect(new DesktopSystemUiRequiredError().message).toMatch(/^system-ui-required: /u);
  });
});
