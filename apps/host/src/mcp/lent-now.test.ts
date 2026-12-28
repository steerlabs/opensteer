import { createId, type AgentGrant } from "@opensteer/core";
import { deviceThingSubject } from "@opensteer/database";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { lentMachineView, lentPhoneDisplay } from "./lent-now.js";

const deviceId = createId("device");
const screen = deviceThingSubject(
  {
    deviceId,
    deviceName: "Phone",
    platform: "ios",
    createdAt: new Date(),
    revision: 1,
    accessPolicy: { ...machineAccessPolicyDefault, use: true, apps: true },
  },
  "screen",
  null,
  { app: null, rule: "allow", access: "read-write", tools: null },
)!;
const grant = (access: "read" | "read-write"): AgentGrant => ({
  scope: "selected",
  tasks: false,
  resources: [{ kind: "device-thing", deviceId, thing: "screen", access }],
});
const sharedMac = "rnr_shared";
const hiddenMac = "rnr_hidden";
const display = {
  definitionId: "iphone-screen",
  driver: { role: "screen", runnerId: hiddenMac, runnerName: "Hidden Mac", generation: 2 },
  drivers: [
    { runnerId: hiddenMac, runnerName: "Hidden Mac", generation: 2, attached: true },
    { runnerId: sharedMac, runnerName: "Shared Mac", generation: 1, attached: true },
  ],
  control: { state: "ready" },
  setup: { location: "driver-mac", driverRunnerId: hiddenMac, driverRunnerName: "Hidden Mac" },
};
const lent = (runnerId: string) => runnerId === sharedMac;

describe("a phone screen as a selected grant reads it", () => {
  it.each([
    ["read", "unavailable"],
    ["read-write", "ready"],
  ] as const)("a %s grant sees live video and only the input it holds", (access, state) => {
    const ready = { state: "ready", reason: null };
    const phoneDisplay = { ...display, view: ready, input: ready };
    const listing = lentPhoneDisplay(phoneDisplay, lent, screen, grant(access));
    expect(listing).toMatchObject({ view: ready, input: { state } });
    const view = lentMachineView(
      { id: deviceId, phoneDisplay, access: { policy: screen.accessPolicy } },
      [screen],
      { lentRunner: lent, grant: grant(access) },
    );
    expect(view.phoneDisplay).toEqual(listing);
    expect(phoneDisplay.input).toEqual(ready);
  });

  it("names no Mac the grant is not lent", () => {
    const projected = lentPhoneDisplay(display, lent, screen, grant("read-write"));
    expect(projected).toEqual({
      definitionId: "iphone-screen",
      driver: null,
      drivers: [display.drivers[1]],
      control: { state: "ready" },
      setup: { location: "driver-mac" },
    });
    expect(JSON.stringify(projected)).not.toContain("Hidden Mac");
    expect(JSON.stringify(projected)).not.toContain(hiddenMac);
  });

  it("keeps a lent Mac and the phone's own app", () => {
    expect(lentPhoneDisplay(display, () => true, screen, grant("read-write"))).toEqual(display);
    const self = { ...display, driver: { ...display.driver, role: "self", runnerId: "rnr_phone" } };
    expect(lentPhoneDisplay(self, lent, screen, grant("read-write")).driver).toEqual(self.driver);
  });

  it("keeps an Android phone's screen helper, which is the phone's, not a Mac's", () => {
    const android = {
      definitionId: "android-phone",
      driver: {
        role: "screen",
        runnerId: "rnr_helper",
        runnerName: "Screen Control",
        generation: 3,
      },
      control: { state: "ready" },
      setup: { location: "android-usb" },
    };
    expect(lentPhoneDisplay(android, lent, screen, grant("read-write"))).toEqual(android);
  });

  it("opensteer_state's device view projects the screen the same way", () => {
    const view = lentMachineView(
      {
        id: "dev_phone",
        name: "iPhone",
        kind: "phone",
        access: { policy: { use: true, apps: true, reach: "nobody" } },
        phoneDisplay: display,
      },
      [screen],
      { lentRunner: lent, grant: grant("read-write") },
    );
    expect(view.phoneDisplay).toEqual(lentPhoneDisplay(display, lent, screen, grant("read-write")));
    expect(JSON.stringify(view)).not.toContain("Hidden Mac");
  });
});

describe('a device whose "Let agents use" is off, as a selected grant reads it', () => {
  const mac = (use: boolean) => ({
    id: "dev_mac",
    name: "Studio Mac",
    kind: "computer",
    status: "online",
    access: { policy: { use, apps: true, reach: "nobody" } },
    apps: [{ definitionId: "apple-messages" }],
    live: { memory: { usedBytes: 1, totalBytes: 2 }, runningTasks: 3, power: { onBattery: true } },
    computerUse: { state: "ready" },
  });
  const held = [
    {
      definitionId: "apple-messages",
      thing: "calendar",
      app: null,
    },
  ] as never;
  it("is named and said to be off, with no live facts and nothing a task could use", () => {
    expect(
      lentMachineView(mac(false), held, {
        grant: grant("read-write"),
        holdsDevice: true,
        canRunTasks: true,
        lentRunner: lent,
      }),
    ).toEqual({
      id: "dev_mac",
      name: "Studio Mac",
      kind: "computer",
      status: "online",
      access: { policy: { use: false, apps: true } },
    });
  });
  it("switched on, a device held whole still says its live facts", () => {
    const view = lentMachineView(mac(true), held, {
      grant: grant("read-write"),
      holdsDevice: true,
      canRunTasks: true,
      lentRunner: lent,
    });
    expect(view).toMatchObject({ live: mac(true).live, canRunTasks: true });
  });
});
