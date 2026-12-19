import type { ComputerUseDataGrants, ComputerUsePermissions } from "@opensteer/protocol";
import type { DesktopDevicePermissions } from "@opensteer/protocol/desktop";
import { describe, expect, it, vi } from "vitest";
import { DevicePermissions, type DevicePermissionsOptions } from "./device-permissions.js";

/** A Mac whose three apps answer with what this holds, or not at all. */
function mac(options: Partial<Pick<DevicePermissionsOptions, "asksHowMuch" | "platform">> = {}) {
  const held = {
    computerUse: { accessibility: "denied", screenRecording: "denied" } as ComputerUsePermissions,
    data: {
      automation: "unknown",
      calendars: "requestable",
      contacts: "requestable",
      "full-disk-access": "denied",
      reminders: "denied",
    } as ComputerUseDataGrants,
    fullDiskAccess: false,
    off: null as string | null,
  };
  const computerUse = {
    ask: vi.fn(async () => held.computerUse),
    off: vi.fn(async () => held.off),
    read: vi.fn(async () => held.computerUse),
    request: vi.fn(async (_pane: string) => held.computerUse),
  };
  const appleData = {
    ask: vi.fn(async () => held.data),
    read: vi.fn(async () => held.data),
    request: vi.fn(async (_grant: string) => held.data),
  };
  const fullDiskAccess = vi.fn(async () => held.fullDiskAccess);
  const announce = vi.fn();
  const permissions = new DevicePermissions({
    announce,
    appleData,
    asksHowMuch: false,
    computerUse,
    fullDiskAccess,
    platform: "darwin",
    ...options,
  });
  const told: DesktopDevicePermissions[] = [];
  const stop = permissions.subscribe((state) => told.push(state));
  return { announce, appleData, computerUse, fullDiskAccess, held, permissions, stop, told };
}

const helperDidNotAnswer = () => Promise.reject(new Error("The helper did not answer."));

describe("DevicePermissions", () => {
  it("merges what each of Opensteer's apps says, without asking macOS for anything", async () => {
    const { appleData, computerUse, held, permissions } = mac();
    held.computerUse = { accessibility: "denied", screenRecording: "granted" };
    await expect(permissions.read()).resolves.toEqual({
      permissions: {
        accessibility: "denied",
        automation: "unknown",
        calendars: "requestable",
        contacts: "requestable",
        "full-disk-access": "denied",
        // Reading Messages takes Opensteer Apple Data's own Full Disk Access, not Opensteer's.
        messages: "denied",
        reminders: "denied",
        "screen-recording": "granted",
      },
    });
    for (const never of [
      computerUse.ask,
      computerUse.request,
      appleData.ask,
      appleData.request,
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
    const { appleData, fullDiskAccess, permissions } = mac({ platform: "linux" });
    await expect(permissions.read()).resolves.toEqual({
      permissions: { accessibility: "denied", "screen-recording": "denied" },
    });
    expect(appleData.read).not.toHaveBeenCalled();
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
      contacts: "requestable",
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
      contacts: "requestable",
    });
    expect(announce).toHaveBeenCalledOnce();

    stop();
    held.computerUse = { accessibility: "denied", screenRecording: "denied" };
    await permissions.read();
    expect(told).toHaveLength(1);
  });

  it("keeps what an app last said when it fails to answer", async () => {
    const { appleData, computerUse, fullDiskAccess, held, permissions, told } = mac();
    held.off = "This build isn’t signed.";
    const known = await permissions.read();
    told.length = 0;

    held.fullDiskAccess = true;
    computerUse.off.mockImplementation(helperDidNotAnswer);
    computerUse.read.mockImplementation(helperDidNotAnswer);
    appleData.read.mockImplementation(helperDidNotAnswer);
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
    const { appleData, held, permissions, told } = mac();
    let answer = (_grants: ComputerUseDataGrants): void => undefined;
    appleData.read.mockImplementationOnce(
      () => new Promise<ComputerUseDataGrants>((resolve) => (answer = resolve)),
    );
    const reading = permissions.read();
    await vi.waitFor(() => expect(told).not.toEqual([]));
    held.computerUse = { accessibility: "granted", screenRecording: "denied" };
    await permissions.state("accessibility");

    answer(held.data);
    await expect(reading).resolves.toMatchObject({
      permissions: { accessibility: "granted", contacts: "requestable" },
    });
    expect(told.at(-1)?.permissions.accessibility).toBe("granted");
  });

  it("asks the app each permission belongs to", async () => {
    const { appleData, computerUse, fullDiskAccess, held, permissions } = mac();
    held.computerUse = { accessibility: "denied", screenRecording: "granted" };
    await expect(permissions.request("screen-recording")).resolves.toBe("granted");
    await expect(permissions.request("accessibility")).resolves.toBe("denied");
    expect(computerUse.request.mock.calls).toEqual([["screen-recording"], ["accessibility"]]);

    held.data = { ...held.data, contacts: "granted" };
    await expect(permissions.request("contacts")).resolves.toBe("granted");
    await expect(permissions.request("messages")).resolves.toBe("denied");
    expect(appleData.request.mock.calls).toEqual([["contacts"], ["full-disk-access"]]);

    // macOS has no question for Opensteer's own; looking is what lists it.
    expect(fullDiskAccess).not.toHaveBeenCalled();
    held.fullDiskAccess = true;
    await expect(permissions.request("full-disk-access")).resolves.toBe("granted");
    expect(fullDiskAccess).toHaveBeenCalledOnce();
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
