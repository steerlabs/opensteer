import { createId, DeviceIdSchema, type AgentGrant, type UserId } from "@opensteer/core";
import { readDeviceRulebook } from "@opensteer/database";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { describe, expect, it, vi } from "vitest";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { macAppTarget, rulebook, thingSubject } from "../mcp/device-things.test-support.js";
import { DeviceAppResolver } from "./device-app-resolver.js";
import type { DeviceComputerOption, DeviceComputerUseGateway } from "./device-computer-gateway.js";

vi.mock("@opensteer/database", async (original) => ({
  ...(await original<typeof import("@opensteer/database")>()),
  readDeviceRulebook: vi.fn(),
}));

const ownerUserId = "usr_00000000-0000-4000-8000-000000000001" as UserId;
const deviceId = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-000000000002");
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" };
const mac = {
  name: "Studio Mac",
  deviceId,
  definitionId: "macos-app",
  ready: true,
  state: "ready",
} as const satisfies DeviceComputerOption;

function fixture() {
  const computerUse = {
    eligibleInventory: vi.fn(async () => ({ machines: [mac], phones: [] })),
    eligibleMachines: vi.fn(async (): Promise<readonly DeviceComputerOption[]> => [mac]),
    installedApps: vi.fn(async () => ({ apps: [], total: 0 })),
    closeForConnection: vi.fn(async () => undefined),
    resolveApp: vi.fn(async () => ({
      identity: notes,
      allowed: true,
      path: "/System/Applications/Notes.app",
      risk: "standard",
      reason: null as string | null,
      running: false,
    })),
  };
  const computerApps = {
    requireAgentAccess: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
  };
  const narrowed = vi.fn(async () => undefined);
  const inputWithdrawn = vi.fn();
  const service = new DeviceAppResolver({
    computerApps: computerApps as never,
    computerUse: computerUse as unknown as DeviceComputerUseGateway,
    database: {} as never,
    definitions: deviceDefinitions,
    onConnectionsChanged: vi.fn(),
    onPluginNarrowed: narrowed,
    onInputAccessWithdrawn: inputWithdrawn,
  });
  return { service, computerUse, computerApps, narrowed, inputWithdrawn };
}

describe("the apps on a computer", () => {
  it("lists the apps with a choice, and those a device resolved without one", async () => {
    const { service } = fixture();
    const chosen = thingSubject({ deviceId, thing: notes, rule: "allow" });
    vi.mocked(readDeviceRulebook).mockResolvedValue(rulebook([chosen]));
    const safari = { bundleId: "com.apple.Safari", displayName: "Safari", teamId: "APPLECOMP1" };
    const named = service.nameApp(deviceId, safari);
    const { machines } = await service.computerUseInventory(ownerUserId);
    expect(
      machines[0]!.apps.map(({ id, name, subject }) => [id, name, subject.rule.decision]),
    ).toEqual([
      [chosen.id, "Notes", "allow"],
      [named, "Safari", "ask"],
    ]);
  });

  it("keeps an app under another signer out of its saved choice", async () => {
    const { service } = fixture();
    const chosen = thingSubject({ deviceId, thing: notes, rule: "allow" });
    vi.mocked(readDeviceRulebook).mockResolvedValue(rulebook([chosen]));
    service.nameApp(deviceId, { ...notes, teamId: "OTHERTEAM1" });
    const { machines } = await service.computerUseInventory(ownerUserId);
    expect(machines[0]!.apps.map(({ teamId }) => teamId)).toEqual(["APPLECOMP1"]);
  });

  it("gives a selected grant the app it names, with no choice and no look-up before", async () => {
    const { service } = fixture();
    vi.mocked(readDeviceRulebook).mockResolvedValue(
      rulebook([thingSubject({ deviceId, thing: notes, rule: "allow" })]),
    );
    const { machines } = await service.computerUseInventory(ownerUserId);
    const grant = {
      scope: "selected",
      tasks: false,
      resources: [
        { ...macAppTarget(deviceId, "com.apple.Safari", "Safari"), access: "read-write" },
      ],
    } as const satisfies AgentGrant;
    expect(service.grantedApps(machines[0]!, grant).map(({ name }) => name)).toEqual(["Safari"]);
    expect(service.grantedApps(machines[0]!, { scope: "everything" })).toBe(machines[0]!.apps);
  });

  it("asks a switched-off Mac nothing about an app a task names", async () => {
    const { service, computerUse, computerApps } = fixture();
    computerApps.requireAgentAccess.mockRejectedValue(
      new DeviceAccessRefusal("device-access-off", deviceId, "apps", "Work Mac", false),
    );
    await expect(
      service.resolveComputerApp({
        deviceId,
        app: "Secret App",
        originatingRunId: createId("run"),
      }),
    ).rejects.toMatchObject({ reason: "device-access-off" });
    // Whether that app is installed there never left the Mac.
    expect(computerUse.resolveApp).not.toHaveBeenCalled();
  });

  it("refuses an app the Mac never lets agents use", async () => {
    const { service, computerUse } = fixture();
    computerUse.resolveApp.mockResolvedValueOnce({
      identity: notes,
      allowed: false,
      path: "/System/Applications/Notes.app",
      risk: "standard",
      reason: "This app is denied",
      running: false,
    });
    await expect(service.resolveComputerApp({ deviceId, app: "Notes" })).rejects.toThrow("denied");
    expect(service.namedApps(deviceId)).toEqual([]);
  });

  it("lists a Mac's installed apps with the listing's own parameters", async () => {
    const { service, computerUse } = fixture();
    const params = { icons: true, limit: 20, offset: 0, query: "Notes" };
    await expect(
      service.installedComputerApps({ actorUserId: ownerUserId, deviceId, ...params }),
    ).resolves.toEqual({ apps: [], total: 0 });
    expect(computerUse.installedApps).toHaveBeenCalledWith(
      deviceId,
      ownerUserId,
      params,
      undefined,
      undefined,
    );
  });

  it("allows the owner's installed app listing while UI control is locked", async () => {
    const { service, computerUse } = fixture();
    const machine = { ...mac, ready: false, state: "unavailable" as const };
    const input = { actorUserId: ownerUserId, deviceId };
    await service.installedComputerApps(input, [machine]);
    expect(computerUse.installedApps).not.toHaveBeenCalled();
    await service.installedComputerApps(input, [{ ...machine, macSession: "locked" }]);
    expect(computerUse.installedApps).toHaveBeenCalledTimes(1);
  });

  it("ends what a narrower rule no longer allows, on that thing alone", async () => {
    const { service, computerUse, narrowed, inputWithdrawn } = fixture();
    const app = thingSubject({ deviceId, thing: notes });
    const phone = { deviceId: createId("device"), platform: "ios" };
    const screen = thingSubject({ ...phone, thing: "screen" });
    const photos = thingSubject({ ...phone, thing: "photos" });
    const row = (thing: typeof app) => ({
      app: thing.app,
      appKey: thing.app ? "com.apple.Notes" : null,
      connectionId: thing.id,
      deviceId: thing.deviceId,
      definitionId: thing.definitionId,
    });
    await service.accessChanged(ownerUserId, [row(app), row(screen), row(photos)]);
    expect(computerUse.closeForConnection.mock.calls).toEqual([
      [deviceId, { kind: "app", appKey: "com.apple.Notes" }],
      [phone.deviceId, { kind: "display", definitionId: "iphone-screen" }],
    ]);
    expect(inputWithdrawn).toHaveBeenCalledExactlyOnceWith(phone.deviceId);
    expect(narrowed).toHaveBeenCalledExactlyOnceWith(ownerUserId, photos.id);
  });
});
