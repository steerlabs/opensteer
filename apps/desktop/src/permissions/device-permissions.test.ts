import type { MacPluginPermissions } from "@opensteer/core";
import type { ComputerUsePermissions, PluginAppsState } from "@opensteer/protocol";
import type { DesktopDevicePermissions } from "@opensteer/protocol/desktop";
import { describe, expect, it, vi } from "vitest";
import { DevicePermissions, type DevicePermissionsOptions } from "./device-permissions.js";

const messages = "com.opensteer.plugin.apple-messages";

/** A Mac whose apps answer with what this holds, or not at all. */
function mac(options: Partial<Pick<DevicePermissionsOptions, "asksHowMuch" | "platform">> = {}) {
  const held = {
    computerUse: { accessibility: "denied", screenRecording: "denied" } as ComputerUsePermissions,
    plugin: { contacts: "requestable", "full-disk-access": "denied" } as MacPluginPermissions,
    fullDiskAccess: false,
    off: null as string | null,
  };
  const computerUse = {
    ask: vi.fn(async () => held.computerUse),
    off: vi.fn(async () => held.off),
    read: vi.fn(async () => held.computerUse),
    request: vi.fn(async (_pane: string) => held.computerUse),
  };
  const plugins = (): PluginAppsState => ({
    [messages]: { name: "Opensteer Messages", permissions: held.plugin },
  });
  const pluginApps = {
    permissions: vi.fn(async (_plugin: string) => held.plugin),
    recheck: vi.fn(),
    request: vi.fn(async (_plugin: string, _permission: string) => held.plugin),
    state: vi.fn(async (_options?: { readonly fresh?: boolean }) => plugins()),
  };
  const fullDiskAccess = vi.fn(async () => held.fullDiskAccess);
  const announce = vi.fn();
  const permissions = new DevicePermissions({
    announce,
    asksHowMuch: false,
    computerUse,
    fullDiskAccess,
    platform: "darwin",
    pluginApps,
    ...options,
  });
  const told: DesktopDevicePermissions[] = [];
  const stop = permissions.subscribe((state) => told.push(state));
  return { announce, computerUse, fullDiskAccess, held, permissions, pluginApps, stop, told };
}

const helperDidNotAnswer = () => Promise.reject(new Error("The helper did not answer."));

describe("DevicePermissions", () => {
  it("merges what each app says, without asking macOS for anything", async () => {
    const { computerUse, held, permissions, pluginApps } = mac();
    held.computerUse = { accessibility: "denied", screenRecording: "granted" };
    await expect(permissions.read()).resolves.toEqual({
      permissions: {
        accessibility: "denied",
        "full-disk-access": "denied",
        "screen-recording": "granted",
      },
      // Reading Messages takes its own plugin's Full Disk Access, not Opensteer's.
      plugins: { [messages]: held.plugin },
    });
    for (const never of [
      computerUse.ask,
      computerUse.request,
      pluginApps.permissions,
      pluginApps.request,
    ] as const)
      expect(never).not.toHaveBeenCalled();
  });

  it("says why Computer Use can't be turned on, and that macOS asks how much to allow", async () => {
    const { held, permissions } = mac({ asksHowMuch: true });
    held.off = "This build isn’t signed.";
    await expect(permissions.read()).resolves.toMatchObject({
      asksHowMuch: true,
      computerUseOff: "This build isn’t signed.",
    });
  });

  it("reads only the desktop's own permissions off a Mac", async () => {
    const { fullDiskAccess, permissions, pluginApps } = mac({ platform: "linux" });
    await expect(permissions.read()).resolves.toEqual({
      permissions: { accessibility: "denied", "screen-recording": "denied" },
    });
    expect(pluginApps.state).not.toHaveBeenCalled();
    expect(fullDiskAccess).not.toHaveBeenCalled();
  });

  it("joins reads already under way", async () => {
    const { computerUse, permissions } = mac();
    const [first, second] = await Promise.all([permissions.read(), permissions.read()]);
    expect(second).toBe(first);
    expect(computerUse.read).toHaveBeenCalledOnce();
    await permissions.read();
    expect(computerUse.read).toHaveBeenCalledTimes(2);
  });

  it("tells pages only of a real change, and Runners only of one to what was already known", async () => {
    const { announce, held, permissions, stop, told } = mac();
    await permissions.read();
    // The first answer is news to the pages; the Runners read for themselves.
    expect(told.at(-1)?.permissions).toMatchObject({
      accessibility: "denied",
      "full-disk-access": "denied",
    });
    expect(announce).not.toHaveBeenCalled();

    told.length = 0;
    await permissions.read();
    await permissions.state("accessibility");
    expect(told).toEqual([]);

    held.computerUse = { accessibility: "granted", screenRecording: "denied" };
    await expect(permissions.state("accessibility")).resolves.toBe("granted");
    expect(told).toHaveLength(1);
    // The whole picture, not only what changed.
    expect(told[0]?.permissions).toMatchObject({
      accessibility: "granted",
      "full-disk-access": "denied",
    });
    expect(announce).toHaveBeenCalledOnce();

    stop();
    held.computerUse = { accessibility: "denied", screenRecording: "denied" };
    await permissions.read();
    expect(told).toHaveLength(1);
  });

  it("keeps what an app last said when it fails to answer", async () => {
    const { computerUse, fullDiskAccess, held, permissions, pluginApps, told } = mac();
    held.off = "This build isn’t signed.";
    const known = await permissions.read();
    told.length = 0;

    held.fullDiskAccess = true;
    computerUse.off.mockImplementation(helperDidNotAnswer);
    computerUse.read.mockImplementation(helperDidNotAnswer);
    pluginApps.state.mockImplementation(helperDidNotAnswer);
    await expect(permissions.read()).resolves.toEqual({
      ...known,
      permissions: { ...known.permissions, "full-disk-access": "granted" },
    });
    expect(told).toHaveLength(1);

    fullDiskAccess.mockImplementation(helperDidNotAnswer);
    await expect(permissions.state("full-disk-access")).rejects.toThrow("did not answer");
    expect(told).toHaveLength(1);
  });

  it("does not undo a permission turned on while a slower app was still being read", async () => {
    const { fullDiskAccess, held, permissions, told } = mac();
    let answer = (_granted: boolean): void => undefined;
    fullDiskAccess.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    const reading = permissions.read();
    await vi.waitFor(() => expect(told).not.toEqual([]));
    held.computerUse = { accessibility: "granted", screenRecording: "denied" };
    await permissions.state("accessibility");

    answer(true);
    await expect(reading).resolves.toMatchObject({
      permissions: { accessibility: "granted", "full-disk-access": "granted" },
    });
    expect(told.at(-1)?.permissions.accessibility).toBe("granted");
  });

  it("asks the app each permission belongs to", async () => {
    const { computerUse, fullDiskAccess, held, permissions, pluginApps } = mac();
    held.computerUse = { accessibility: "denied", screenRecording: "granted" };
    await expect(permissions.request("screen-recording")).resolves.toBe("granted");
    await expect(permissions.request("accessibility")).resolves.toBe("denied");
    expect(computerUse.request.mock.calls).toEqual([["screen-recording"], ["accessibility"]]);

    held.plugin = { contacts: "granted", "full-disk-access": "granted" };
    await expect(permissions.request("contacts", messages)).resolves.toBe("granted");
    await expect(permissions.state("full-disk-access", messages)).resolves.toBe("granted");
    await expect(permissions.state("calendars", messages)).resolves.toBe("unknown");
    expect(pluginApps.request.mock.calls).toEqual([[messages, "contacts"]]);

    // macOS has no question for Opensteer's own; looking is what lists it.
    expect(fullDiskAccess).not.toHaveBeenCalled();
    held.fullDiskAccess = true;
    await expect(permissions.request("full-disk-access")).resolves.toBe("granted");
    expect(fullDiskAccess).toHaveBeenCalledOnce();
  });

  it("tells the Runners and the pages when a plugin's app says something new", async () => {
    const { announce, held, permissions, pluginApps, told } = mac();
    await permissions.read();
    held.plugin = { ...held.plugin, contacts: "granted" };
    await permissions.pluginsChanged();
    expect(announce).toHaveBeenCalledOnce();
    expect(told.at(-1)?.plugins?.[messages]?.contacts).toBe("granted");
    // Only a page asks the apps themselves again.
    expect(pluginApps.state.mock.calls).toEqual([[{ fresh: true }], []]);
  });

  it("has the plugins' apps asked again only once the person was in System Settings", () => {
    const { announce, permissions, pluginApps, stop } = mac();
    stop();
    permissions.refresh();
    permissions.inSystemSettings();
    expect(pluginApps.recheck).not.toHaveBeenCalled();
    permissions.refresh();
    permissions.refresh();
    expect(pluginApps.recheck).toHaveBeenCalledOnce();
    // Before the Runners read what the apps say.
    expect(pluginApps.recheck.mock.invocationCallOrder[0]).toBeLessThan(
      announce.mock.invocationCallOrder[1]!,
    );
  });

  it("has the Runners read again when the person comes back, and reads only for a page", async () => {
    const { announce, computerUse, permissions, stop } = mac();
    permissions.refresh();
    await vi.waitFor(() => expect(computerUse.read).toHaveBeenCalledOnce());
    expect(announce).toHaveBeenCalledOnce();

    await permissions.read();
    computerUse.off.mockClear();
    stop();
    permissions.refresh();
    expect(announce).toHaveBeenCalledTimes(2);
    // Every read begins with this one.
    expect(computerUse.off).not.toHaveBeenCalled();
  });
});
