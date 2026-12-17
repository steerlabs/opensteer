import { describe, expect, it } from "vitest";
import type { DeviceCapabilityReason } from "@opensteer/protocol";
import { mockPhone } from "../mock/mock-phones.js";
import { mockIphoneScreenDevice } from "../mock/mock-screen-devices.js";
import { newOwnerViewReadiness, computerReasonWords } from "./computer-reasons.js";
import {
  phoneHasApp,
  phonePlatform,
  phoneRemovalCopy,
  phoneScreenAccess,
  phoneScreenAttachedMacs,
  phoneScreenChoices,
  phoneScreenDisconnectCopy,
  phoneScreenMacStatusLabel,
  phoneScreenMaxGeneration,
  phoneScreenRemovalCopy,
  phoneScreenStatus,
  phoneScreenTurnOff,
  phoneScreenTurnOffCopy,
  screenControlAttached,
} from "./phone-screen.js";

describe("a Mac-driven phone's status", () => {
  it("tells a disconnected driver from an unplugged phone and an offline Mac", () => {
    const detached = mockIphoneScreenDevice("detached");
    const ready = mockIphoneScreenDevice("ready");
    const unplugged = {
      ...ready,
      phoneDisplay: {
        ...ready.phoneDisplay!,
        control: { state: "unavailable" as const, reason: { kind: "not-connected" as const } },
      },
    };
    expect(
      [detached, unplugged, mockIphoneScreenDevice("driver-offline"), ready].map((machine) => {
        const status = phoneScreenStatus(machine)!;
        return [status.label, status.needsSetup];
      }),
    ).toEqual([
      ["Not connected", true],
      ["Not plugged in or not on the same Wi‑Fi", false],
      ["Alex’s MacBook Pro is offline", false],
      ["Ready", false],
    ]);
  });

  it("tells the person that screen control returns when the driving Mac wakes", () => {
    const phone = mockIphoneScreenDevice("driver-offline");
    expect(
      phoneScreenStatus({
        ...phone,
        phoneDisplay: {
          ...phone.phoneDisplay!,
          control: { state: "unavailable", reason: { kind: "driver-asleep" } },
        },
      }),
    ).toEqual({
      label: "Asleep on Alex’s MacBook Pro",
      fix: "Screen control comes back when Alex’s MacBook Pro wakes.",
      tone: "waiting",
      needsSetup: false,
    });
  });

  it("never sends an Android phone's owner to a Mac", () => {
    const phone = mockPhone({
      id: "rnr_d4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4",
      name: "Pixel 9",
      platform: "android",
      app: null,
      screen: {
        runnerId: "rnr_d5d5d5d5-d5d5-4d5d-8d5d-d5d5d5d5d5d5",
        runnerName: "Pixel 9",
        access: "read-write",
      },
    });
    const because = (kind: DeviceCapabilityReason["kind"]) =>
      phoneScreenStatus({
        ...phone,
        phoneDisplay: {
          ...phone.phoneDisplay!,
          control: { state: "unavailable", reason: { kind } },
        },
      });
    expect(phoneScreenStatus(phone)).toEqual({
      label: "Ready",
      fix: null,
      tone: "online",
      needsSetup: false,
    });
    expect(because("driver-offline")).toMatchObject({ label: "Offline", tone: "offline" });
    expect(because("driver-stopped")?.label).toBe("Stopped on the phone");
    expect(because("permission-required")).toEqual({
      label: "Needs setup",
      fix: "Turn on Opensteer Screen Control in the phone’s Accessibility settings.",
      tone: "waiting",
      needsSetup: true,
    });
    for (const kind of ["driver-offline", "driver-stopped", "driver-update-required"] as const)
      expect(JSON.stringify(because(kind))).not.toMatch(/Mac/u);
    expect(phoneScreenStatus({ ...phone, phoneDisplay: null })).toBeNull();
  });

  it("distinguishes Local Network permission from Xcode/developer tools setup", () => {
    const ready = mockIphoneScreenDevice("ready");
    const withReason = (kind: "permission-required" | "setup-required") =>
      phoneScreenStatus({
        ...ready,
        phoneDisplay: {
          ...ready.phoneDisplay!,
          control: { state: "unavailable" as const, reason: { kind } },
        },
      })!;
    expect(withReason("permission-required")).toMatchObject({
      label: "Needs Local Network access",
      needsSetup: true,
    });
    expect(withReason("permission-required").fix).toContain("Local Network");
    expect(withReason("setup-required")).toMatchObject({
      label: "Needs setup",
      needsSetup: true,
    });
    expect(withReason("setup-required").fix).toContain("Xcode");
    expect(withReason("setup-required").fix).toContain("USB");
  });
});

it("does not prescribe an on-phone update for an unsupported iPhone view", () => {
  expect(
    computerReasonWords("unsupported", {
      machine: "Work iPhone",
      target: "Work iPhone",
      phone: true,
    }),
  ).toBe("Live view isn’t available for Work iPhone yet.");
});

it("tells a Mac that cannot show a window why, never that it will come", () => {
  const names = { machine: "Studio Mac", target: "Safari", phone: false };
  // Its Opensteer said it cannot show windows: updating it is the move.
  expect(computerReasonWords("computer-view-unsupported", names)).toBe(
    "Update Opensteer on Studio Mac to see Safari.",
  );
  // This Mac cannot capture the window itself: nothing to wait for.
  expect(computerReasonWords("unsupported", names)).toBe(
    "Live view isn’t available for Safari on Studio Mac.",
  );
  expect(
    computerReasonWords("browser-tab-open-failed", {
      machine: "Studio Mac",
      target: "The new tab",
      phone: false,
    }),
  ).toBe("Couldn’t open this page. Try again.");
});

it("keeps owner viewing independent of the agent Apps switch", () => {
  expect(newOwnerViewReadiness(mockIphoneScreenDevice("apps-off"), true)).toBeNull();
});

describe("multi-Mac iPhone status and copy", () => {
  it("pluralizes offline and not-connected wording and per-Mac disconnect/removal copy", () => {
    const base = mockIphoneScreenDevice("driver-offline");
    const macA = base.phoneDisplay!.drivers![0]!;
    const macB = {
      ...macA,
      runnerId: "rnr_44444444-4444-4444-8444-444444444444" as typeof macA.runnerId,
      runnerName: "Sam’s MacBook Air",
      generation: 3,
      active: false,
      online: false,
    };
    const twoOffline = {
      ...base,
      phoneDisplay: {
        ...base.phoneDisplay!,
        drivers: [macA, macB],
      },
    };
    expect(phoneScreenAttachedMacs(twoOffline)).toHaveLength(2);
    expect(phoneScreenMaxGeneration(twoOffline)).toBe(3);
    expect(phoneScreenStatus(twoOffline)).toMatchObject({
      label: "Alex’s MacBook Pro and Sam’s MacBook Air are offline",
      tone: "offline",
    });
    expect(phoneScreenStatus(twoOffline)?.fix).toContain("Alex’s MacBook Pro or Sam’s MacBook Air");

    const twoNotConnected = {
      ...twoOffline,
      phoneDisplay: {
        ...twoOffline.phoneDisplay!,
        control: { state: "unavailable" as const, reason: { kind: "not-connected" as const } },
      },
    };
    expect(phoneScreenStatus(twoNotConnected)?.fix).toContain(
      "Alex’s MacBook Pro or Sam’s MacBook Air",
    );

    expect(phoneScreenMacStatusLabel({ active: true, online: true, transport: "wifi" })).toBe(
      "Active · Wi‑Fi",
    );
    expect(phoneScreenMacStatusLabel({ active: true, online: true, transport: "usb" })).toBe(
      "Active · USB",
    );
    expect(phoneScreenMacStatusLabel({ active: false, online: true, transport: null })).toBe(
      "Standby",
    );
    expect(phoneScreenMacStatusLabel({ active: false, online: false, transport: null })).toBe(
      "Offline",
    );

    const partialDisconnect = phoneScreenDisconnectCopy("Work iPhone", "Alex’s MacBook Pro", [
      "Sam’s MacBook Air",
    ]);
    expect(partialDisconnect.title).toBe("Disconnect Alex’s MacBook Pro?");
    expect(partialDisconnect.body).toContain("Sam’s MacBook Air can still control it when nearby.");

    const multiRemoval = phoneScreenRemovalCopy("Work iPhone", "Alex’s MacBook Pro", [
      "Sam’s MacBook Air",
    ]);
    expect(multiRemoval.body).toContain(
      "Alex’s MacBook Pro and Sam’s MacBook Air and any other phones they control stay as they are.",
    );
  });
});

describe("a phone's app and screen", () => {
  const phone = (app: string | null) =>
    mockPhone({
      id: "rnr_e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5",
      name: "Pixel 9",
      platform: "android",
      app,
      screen: {
        runnerId: "rnr_e6e6e6e6-e6e6-4e6e-8e6e-e6e6e6e6e6e6",
        runnerName: "Pixel 9",
        access: null,
      },
    });

  it("tells the Opensteer app from screen control an older Home lists as the phone's own", () => {
    expect(phoneHasApp(phone("rnr_e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7"))).toBe(true);
    expect(phoneHasApp(phone(null))).toBe(false);
    const helper = phone(null).drivers![0]!;
    expect(
      phoneHasApp({
        drivers: [{ ...helper, role: "self" }],
        phoneDisplay: { ...phone(null).phoneDisplay!, driver: { ...helper, role: "self" } },
      }),
    ).toBe(false);
  });

  it("reads what agents may do with the screen from the Home's Screen entry", () => {
    const set = (access: "read" | "read-write" | null) =>
      mockPhone({
        id: "rnr_e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5",
        name: "Pixel 9",
        platform: "android",
        app: null,
        screen: {
          runnerId: "rnr_e6e6e6e6-e6e6-4e6e-8e6e-e6e6e6e6e6e6",
          runnerName: "Pixel 9",
          access,
        },
      });
    expect([set("read-write"), set("read"), set(null)].map(phoneScreenAccess)).toEqual([
      "read-write",
      "read",
      null,
    ]);
    expect(phoneScreenAccess({ ...set("read"), phoneDisplay: null })).toBeNull();
  });

  it("tells an iPhone from an Android phone by its screen control, else by its app", () => {
    const iphone = mockPhone({
      id: "rnr_e8e8e8e8-e8e8-4e8e-8e8e-e8e8e8e8e8e8",
      name: "Alex’s iPhone",
      platform: "ios",
      app: "rnr_e9e9e9e9-e9e9-4e9e-8e9e-e9e9e9e9e9e9",
      screen: null,
    });
    expect(phonePlatform(phone(null))).toBe("android");
    expect(phonePlatform(iphone)).toBe("ios");
    expect(phonePlatform(mockIphoneScreenDevice("ready"))).toBe("ios");
    expect(phonePlatform({ ...iphone, device: null, kind: "agent-phone" })).toBe("android");
    expect(phonePlatform({ ...iphone, device: null })).toBeNull();
  });

  it("finds screen control attached through its own helper or any of an iPhone's Macs", () => {
    expect(screenControlAttached(phone(null))).toBe(true);
    expect(screenControlAttached({ phoneDisplay: null })).toBe(false);
    const helper = phone(null).phoneDisplay!;
    expect(
      screenControlAttached({
        phoneDisplay: { ...helper, driver: { ...helper.driver!, attached: false } },
      }),
    ).toBe(false);
    expect(screenControlAttached(mockIphoneScreenDevice("ready"))).toBe(true);
    expect(screenControlAttached(mockIphoneScreenDevice("detached"))).toBe(false);
  });

  it("turns screen control off in one command where the Home serves phones whole", () => {
    const app = "rnr_e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7";
    const iphone = (withApp: boolean) =>
      mockPhone({
        id: "rnr_e8e8e8e8-e8e8-4e8e-8e8e-e8e8e8e8e8e8",
        name: "Alex’s iPhone",
        platform: "ios",
        app: withApp ? app : null,
        screen: {
          runnerId: "rnr_eaeaeaea-eaea-4eae-8eae-eaeaeaeaeaea",
          runnerName: "Alex’s MacBook Pro",
          access: "read-write",
        },
      });
    expect(phoneScreenTurnOff(phone(app), true)).toBe("phone");
    expect(phoneScreenTurnOff(iphone(true), true)).toBe("phone");
    // An older Home lets an iPhone go one Mac at a time and keeps no Android phone without its helper.
    expect(phoneScreenTurnOff(iphone(true), false)).toBe("each-mac");
    expect(phoneScreenTurnOff(phone(app), false)).toBeNull();
    // A phone of only its screen is removed instead, and one without screen control has none.
    expect(phoneScreenTurnOff(phone(null), true)).toBeNull();
    expect(phoneScreenTurnOff(iphone(false), true)).toBeNull();
    expect(phoneScreenTurnOff({ ...phone(app), phoneDisplay: null }, true)).toBeNull();
  });

  it("offers the same three screen choices everywhere", () => {
    expect(phoneScreenChoices.map(({ value, label }) => [value, label])).toEqual([
      ["none", "Off"],
      ["read", "View only"],
      ["read-write", "View and control"],
    ]);
  });

  it("says what turning screen control off keeps and what removing a phone stops", () => {
    expect(phoneScreenTurnOffCopy("Pixel 9").body).toBe(
      "Agents will no longer see or tap Pixel 9’s screen. The Opensteer app stays signed in on Pixel 9. You can set it up again any time.",
    );
    const removal = (input: { app: boolean; screen: boolean; ios: boolean }) =>
      phoneRemovalCopy({ name: "Pixel 9", deploymentName: "Studio Mac", ...input });
    expect(removal({ app: true, screen: true, ios: false })).toMatchObject({
      label: "Remove phone",
      detail: "Signs out the Opensteer app and turns off screen control.",
      title: "Remove Pixel 9?",
      body: "Signs the Opensteer app out on Pixel 9 and turns off screen control. Agents lose access right away, and its approvals and tab are removed.",
    });
    expect(removal({ app: true, screen: false, ios: false }).detail).toBe(
      "Signs out the Opensteer app.",
    );
    expect(removal({ app: false, screen: true, ios: false }).body).toMatch(
      /^Turns off screen control and removes Pixel 9 from Studio Mac\./u,
    );
    expect(removal({ app: true, screen: true, ios: true }).body).toContain(
      "Developer Mode and Trust stay on the iPhone",
    );
  });
});
