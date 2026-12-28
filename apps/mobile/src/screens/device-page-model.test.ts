import { RunnerIdSchema } from "@opensteer/core";
import { mockDeviceMachine, mockIphoneScreenDevice } from "@opensteer/client/mock";
import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { deviceRemoval } from "./device-page-model.js";

const machine = (overrides: Partial<MachineSummary>) =>
  mockDeviceMachine({
    access: null,
    allowedModules: ["browser", "integrations", "shell"],
    computerUse: null,
    modules: {
      browser: { checkedAt: null, detail: null, readiness: "ready" },
      integrations: { checkedAt: null, detail: null, readiness: "ready" },
      shell: { checkedAt: null, detail: null, readiness: "ready" },
    },
    name: "MacBook Pro (2)",
    ownership: "mine",
    revocable: true,
    status: "online",
    ...overrides,
  } as MachineSummary);

describe("removing a device", () => {
  it("says what removing another device does, and never offers it for Home", () => {
    const none = { profiles: [] };
    const away = deviceRemoval(machine({ status: "offline" }), none)!;
    expect(away).toMatchObject({
      label: "Remove",
      title: "Remove MacBook Pro (2)?",
      confirm: "Remove",
    });
    expect(away.message).not.toMatch(/it finishes|are deleted/i);
    expect(away.message).toContain("agents lose access");
    expect(away.message).toContain("browser profiles");
    expect(away.message).toMatch(/saved sign-ins may remain/i);
    const named = deviceRemoval(
      machine({
        id: "dev_11111111-1111-4111-8111-111111111111",
        selfRunnerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
        status: "offline",
      }),
      {
        ...none,
        profiles: [
          { homeRunnerId: "rnr_11111111-1111-4111-8111-111111111111", name: "Work" },
          { homeRunnerId: "rnr_other", name: "Personal" },
        ],
      },
    )!.message;
    expect(named).toContain("browser profile Work");
    expect(named).toMatch(/saved sign-ins may remain/i);
    expect(named).not.toMatch(/Personal|are deleted|erases it|it finishes/i);
    expect(deviceRemoval(machine({ kind: "home" }), none)).toBeNull();
  });

  it("warns about waiting and running tasks and paused automations even on an offline computer", () => {
    const computer = machine({
      id: "rnr_11111111-1111-4111-8111-111111111111",
      allowedModules: ["agents", "browser", "shell"],
      status: "offline",
      device: { form: "laptop", platform: "windows" },
    });
    const message = deviceRemoval(computer, { profiles: [] })!.message;
    expect(message).toContain("Its waiting and running tasks fail");
    expect(message).toMatch(/automations (will )?pause/i);
    expect(message).toContain(
      "Even idle tasks may never run again. Adding the computer back won’t restore them.",
    );
    expect(message).toContain(
      "Once this computer is removed, agents lose access and linked Opensteer sign-ins end.",
    );
    expect(message).toMatch(/saved sign-ins may remain/i);
    expect(message).not.toContain("passwords");
  });

  it("warns that Mac removal can erase passwords shared with other Homes and ends screen control", () => {
    const mac = machine({
      id: "rnr_11111111-1111-4111-8111-111111111111",
      device: { form: "laptop", platform: "macos" },
    });
    const message = deviceRemoval(mac, { profiles: [] })!.message;
    expect(message).toMatch(/tries to (erase|delete).*passwords, cards and iPhone passcodes/i);
    expect(message).toContain("other Opensteers");
    expect(message).toMatch(/screen control through this Mac stops/i);
  });

  it("explains asleep devices calmly and hides the notice for online or offline ones", async () => {
    const { deviceAsleepDetail } = await import("./device-page-model.js");
    expect(
      deviceAsleepDetail(machine({ asleepSince: "2026-04-12T10:15:00.000Z", status: "offline" })),
    ).toBe("Its tabs and apps wait until it wakes. Agents can’t use it meanwhile.");
    expect(deviceAsleepDetail(machine({ status: "offline" }))).toBeNull();
    expect(
      deviceAsleepDetail(machine({ asleepSince: "2026-04-12T10:15:00.000Z", status: "online" })),
    ).toBeNull();
  });
});

/*
 * Removing another phone says what stops on it: its Opensteer app, its screen control, or both.
 * This phone signs itself out instead, in `phone-sign-out.ts`'s words.
 */
describe("another phone's way out", () => {
  const app = {
    role: "self" as const,
    runnerId: RunnerIdSchema.parse("rnr_c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1"),
    runnerName: "Pixel 7",
    generation: 1,
    attached: true,
  };
  const helper = {
    ...app,
    role: "screen" as const,
    runnerId: RunnerIdSchema.parse("rnr_cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
  };
  const pixel = (has: { app: boolean; screen: boolean }, status = "online") =>
    ({
      id: helper.runnerId,
      name: "Pixel 7",
      kind: "phone",
      status,
      ownership: "mine",
      revocable: true,
      capabilities: [],
      device: { form: "phone", platform: "android" },
      selfRunnerId: has.app ? app.runnerId : null,
      drivers: [...(has.app ? [app] : []), ...(has.screen ? [helper] : [])],
      phoneDisplay: has.screen ? { setup: { location: "android-usb" }, driver: helper } : null,
    }) as unknown as MachineSummary;
  const there = { profiles: [], deploymentName: "Alex's Mac" };

  it("allows for an offline app when screen control keeps the phone online", () => {
    const phone = pixel({ app: true, screen: true });
    const { message } = deviceRemoval(phone, {
      profiles: [{ homeRunnerId: app.runnerId, name: "Shopping" }],
    })!;
    expect(message).toContain("browser profile Shopping");
    expect(message).toMatch(/saved sign-ins may remain.*until the app reconnects/i);
    expect(message).toMatch(/restart the app/i);
    expect(message).not.toMatch(/are deleted|it finishes/i);
  });

  it("warns that iPhone profile cleanup can need an app restart", () => {
    const phone = pixel({ app: true, screen: false });
    const { message } = deviceRemoval(
      {
        ...phone,
        device: { form: "phone", platform: "ios" },
      },
      there,
    )!;
    expect(message).toMatch(/saved sign-ins may remain.*until the app reconnects/i);
    expect(message).toMatch(/restart the app/i);
    expect(message).not.toMatch(/screen control|Developer Mode|Trust/);
  });

  it("keeps the pairing warning when an iPhone still has its app but the Mac was disconnected", () => {
    const disconnected = mockIphoneScreenDevice("detached");
    const { message } = deviceRemoval(
      {
        ...disconnected,
        selfRunnerId: app.runnerId,
        drivers: [app, ...disconnected.drivers],
      },
      there,
    )!;
    expect(message).toContain("Opensteer app");
    expect(message).toContain("Developer Mode and Trust");
    expect(message).not.toMatch(/turns off screen control/i);
  });

  it("says what removing another phone stops on it", () => {
    const both = deviceRemoval(pixel({ app: true, screen: true }), there)!;
    expect(both).toMatchObject({ label: "Remove phone", title: "Remove Pixel 7?" });
    expect(both.confirm).toBe("Remove phone");
    expect(both.message).toContain("Opensteer app");
    expect(both.message).toContain("screen control");
    expect(both.message).toContain("browser profiles");

    const profiles = [
      { homeRunnerId: app.runnerId, name: "Work" },
      { homeRunnerId: app.runnerId, name: "Shopping" },
      { homeRunnerId: helper.runnerId, name: "Personal" },
    ];
    const named = deviceRemoval(pixel({ app: true, screen: true }, "offline"), { profiles })!;
    expect(named.message).toContain("2 browser profiles");
    expect(named.message.match(/until the app reconnects/g)).toHaveLength(1);
    expect(named.message).not.toMatch(/Personal|tasks waiting|automations|passwords/i);

    const screenOnly = deviceRemoval(pixel({ app: false, screen: true }, "offline"), {
      ...there,
      profiles,
    })!;
    expect(screenOnly.message).toContain("Alex's Mac");
    expect(screenOnly.message).not.toMatch(/it finishes|reconnects|restart|tasks can run/i);
    // Only the Opensteer app keeps browser profiles on a phone.
    expect(screenOnly.message).not.toMatch(/browser profile|sign-ins|tasks waiting|automations/i);
  });
});
