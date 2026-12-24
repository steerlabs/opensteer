import { createId, DeviceIdSchema } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { testHostApiContext } from "../server/test-host-api-context.js";
import { createDeviceRpcHandlers } from "./device-routes.js";

it("lists the apps of the computer a Runner is on, a Mac's apart from Windows' and Linux's", async () => {
  const owner = createId("user");
  const runnerId = createId("runner");
  const deviceId = DeviceIdSchema.parse(createId("device"));
  const notes = {
    identity: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
    running: false,
    lastUsedAt: null,
    risk: "standard",
  };
  const calculator = {
    ...notes,
    identity: {
      platform: "linux",
      desktopId: "org.gnome.Calculator.desktop",
      packageIdentity: "deb:gnome-calculator",
      executableIdentity: "/usr/bin/gnome-calculator",
      displayName: "Calculator",
    },
  };
  const installedComputerApps = vi.fn(async () => ({ apps: [notes, calculator], total: 2 }));
  const handlers = createDeviceRpcHandlers({
    devices: {
      selfDeviceId: async (id: string) => (id === runnerId ? deviceId : null),
      appResolver: { installedComputerApps },
    },
    settings: { skills: async () => [] },
  } as never);
  const result = await handlers["computer.apps.installed"](
    { runnerId, limit: 20, offset: 0 } as never,
    testHostApiContext(owner),
  );
  expect(result).toMatchObject({
    ok: true,
    data: {
      total: 2,
      apps: [{ identity: { bundleId: "com.apple.Notes" } }],
      desktopApps: [{ identity: { desktopId: "org.gnome.Calculator.desktop" } }],
    },
  });
  expect(installedComputerApps).toHaveBeenCalledWith({
    deviceId,
    actorUserId: owner,
    limit: 20,
    offset: 0,
  });
});
