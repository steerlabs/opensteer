import { describe, expect, it } from "vitest";
import { mockIphoneScreenDevice } from "../mock/mock-screen-devices.js";
import { newOwnerViewReadiness, computerReasonWords } from "./computer-reasons.js";
import {
  phoneScreenAttachedMacs,
  phoneScreenDisconnectCopy,
  phoneScreenMacStatusLabel,
  phoneScreenMaxGeneration,
  phoneScreenRemovalCopy,
  phoneScreenStatus,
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

  it("says nothing for a phone no Mac drives", () => {
    const ready = mockIphoneScreenDevice("ready");
    expect(
      phoneScreenStatus({
        ...ready,
        phoneDisplay: { ...ready.phoneDisplay!, setup: { location: "android-usb" } },
      }),
    ).toBeNull();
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
