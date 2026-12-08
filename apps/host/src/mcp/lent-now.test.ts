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

  it("opensteer_state's device view projects the screen the same way", () => {
    const view = lentMachineView(
      { id: "dev_phone", name: "iPhone", kind: "phone", phoneDisplay: display },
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
