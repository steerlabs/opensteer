import { RunnerIdSchema } from "@opensteer/core";
import { mockDeviceMachine } from "@opensteer/client/mock";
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
    expect(deviceRemoval(machine({ status: "offline" }), none)).toEqual({
      label: "Remove",
      title: "Remove MacBook Pro (2)?",
      message:
        "It is signed out and agents can't use it. It finishes the next time it connects. Browser profiles kept on it are deleted.",
      confirm: "Remove",
    });
    // The profiles it holds are named, and an away device erases them when it next connects.
    expect(
      deviceRemoval(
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
      )?.message,
    ).toBe(
      "It is signed out and agents can't use it. It finishes the next time it connects. Its browser profile Work and its sign-ins are deleted. MacBook Pro (2) erases it the next time it connects.",
    );
    expect(deviceRemoval(machine({ kind: "home" }), none)).toBeNull();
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

  it("says what removing another phone stops on it", () => {
    const both = deviceRemoval(pixel({ app: true, screen: true }), there)!;
    expect(both).toMatchObject({ label: "Remove phone", title: "Remove Pixel 7?" });
    expect(both.confirm).toBe("Remove phone");
    expect(both.message).toContain("Opensteer app");
    expect(both.message).toContain("screen control");
    expect(both.message).toContain("Browser profiles kept on it are deleted.");

    const screenOnly = deviceRemoval(pixel({ app: false, screen: true }, "offline"), there)!;
    expect(screenOnly.message).toContain("Alex's Mac");
    expect(screenOnly.message).toContain("It finishes the next time it connects.");
    // Only the Opensteer app keeps browser profiles on a phone.
    expect(screenOnly.message).not.toContain("Browser profiles");
  });
});
