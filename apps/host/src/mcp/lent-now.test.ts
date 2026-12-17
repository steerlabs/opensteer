import { describe, expect, it } from "vitest";
import { lentMachineView, lentPhoneDisplay } from "./lent-now.js";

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
  it("names no Mac the grant is not lent", () => {
    const projected = lentPhoneDisplay(display, lent);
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
    expect(lentPhoneDisplay(display, () => true)).toEqual(display);
    const self = { ...display, driver: { ...display.driver, role: "self", runnerId: "rnr_phone" } };
    expect(lentPhoneDisplay(self, lent).driver).toEqual(self.driver);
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
    expect(lentPhoneDisplay(android, lent)).toEqual(android);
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
      [
        {
          definitionId: "iphone-screen",
          target: {
            kind: "computer-app",
            approvalId: "con_screen",
            deviceId: "dev_phone",
            app: { kind: "phone-screen", definitionId: "iphone-screen" },
          },
        },
      ],
      { lentRunner: lent },
    );
    expect(view.phoneDisplay).toEqual(lentPhoneDisplay(display, lent));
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
      target: { kind: "plugin", target: { kind: "device-account" } },
    },
  ] as never;
  it("is named and said to be off, with no live facts and nothing a task could use", () => {
    expect(
      lentMachineView(mac(false), held, { holdsDevice: true, canRunTasks: true, lentRunner: lent }),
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
      holdsDevice: true,
      canRunTasks: true,
      lentRunner: lent,
    });
    expect(view).toMatchObject({ live: mac(true).live, canRunTasks: true });
  });
});
