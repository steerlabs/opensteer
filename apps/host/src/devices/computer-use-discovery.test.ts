import { createId } from "@opensteer/core";
import { thingSubject } from "../mcp/device-things.test-support.js";
import { gatherComputerAccess } from "./computer-access.js";
import type { DeviceService } from "./device-service.js";
import { describe, expect, it } from "vitest";
import {
  computerAppDiscovery,
  computerMachineProblem,
  phoneDiscovery,
  type PhoneDiscoveryFacts,
} from "./computer-use-discovery.js";

const phone: PhoneDiscoveryFacts = {
  phone: { name: "Pixel", state: "ready", computerId: "dev_pixel" },
  decision: "ask",
  canAct: false,
  heldByAnotherRun: false,
};
describe("computer access", () => {
  it("reports a temporary lock after connectivity and version checks, and Don't allow first", () => {
    const machine = { name: "Studio", state: "unavailable", macSession: "locked" as const };
    expect(computerMachineProblem(machine)?.blocked.message).toContain("locked");
    expect(computerMachineProblem({ ...machine, state: "offline" })?.blocked.code).toBe(
      "computer_offline",
    );
    expect(computerMachineProblem({ ...machine, computerUseVersion: 1 })?.blocked.code).toBe(
      "update_required",
    );
    expect(computerMachineProblem({ ...machine, state: "permission-required" })?.blocked.code).toBe(
      "permission_required",
    );
    expect(
      computerAppDiscovery({
        machine,
        app: "Notes",
        computerId: "mac",
        decision: "refuse",
        canAct: false,
        heldByAnotherRun: false,
      }),
    ).toMatchObject({ blocked: { code: "blocked_by_owner" } });
  });

  it("ignores this Run's holding and reports a different Run's holding", async () => {
    const run = { runId: "run_this" } as Parameters<DeviceService["computerAccess"]>[1];
    let holdingRun = "run_this";
    const deviceId = createId("device");
    const platform = {
      appResolver: {
        computerUseInventory: async () => ({
          machines: [],
          phones: [
            {
              deviceId,
              definitionId: "android-phone",
              name: "Pixel",
              state: "ready",
              screen: thingSubject({
                deviceId,
                platform: "android",
                thing: "screen",
                rule: "allow",
                access: "read",
              }),
            },
          ],
        }),
        computerAppHolders: () =>
          new Map([["display:android-phone", { runId: holdingRun, threadTitle: "Calendar" }]]),
      },
      requesterGrant: async () => null,
      computerToolEnabled: () => true,
      computerUseVersion: () => 2,
      localDeviceAccessBlocked: async () => undefined,
    } as unknown as DeviceService;
    const input = { ownerUserId: "user" } as Parameters<DeviceService["computerAccess"]>[0];
    const runless = await gatherComputerAccess(platform, input);
    expect(runless.phone(runless.phones[0]!)).toEqual({
      blocked: expect.objectContaining({
        code: "unavailable",
        next: expect.stringContaining("opensteer_task_send"),
      }),
    });
    const own = await gatherComputerAccess(platform, input, run);
    expect(own.phone(own.phones[0]!)).toEqual({ access: "read" });
    holdingRun = "run_other";
    const other = await gatherComputerAccess(platform, input, run);
    expect(other.phone(other.phones[0]!).blocked).toMatchObject({
      code: "in_use",
      message: "Pixel is in use by another task.",
    });
  });
  it("answers for a Mac app nobody made a choice for, and keeps version facts explicit", async () => {
    let version: number | undefined = 2;
    let state = "ready";
    const deviceId = createId("device");
    const notes = { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null };
    const device = thingSubject({ deviceId, thing: notes });
    const platform = {
      appResolver: {
        computerUseInventory: async () => ({
          machines: [{ deviceId, name: "Mac", state, device, apps: [] }],
          phones: [],
        }),
        computerAppHolders: () => new Map(),
      },
      requesterGrant: async () => null,
      computerUseVersion: () => version,
      localDeviceAccessBlocked: async () => undefined,
    } as unknown as DeviceService;
    const input = { ownerUserId: "user", runId: "run_this" } as Parameters<
      DeviceService["computerAccess"]
    >[0];
    const access = await gatherComputerAccess(platform, input);
    expect(access.appEntries(access.machines[0]!)).toEqual([]);
    expect(access.app(access.machines[0]!, notes)).toMatchObject({
      blocked: { code: "access_required", message: "Notes on Mac asks first." },
    });
    version = undefined;
    const outdated = await gatherComputerAccess(platform, input);
    expect(outdated.machine(outdated.machines[0]!)?.blocked.code).toBe("update_required");
    state = "offline";
    const offline = await gatherComputerAccess(platform, input);
    expect(offline.machine(offline.machines[0]!)?.blocked.code).toBe("computer_offline");
  });
  it("says a phone asks first until the person allows it", () => {
    expect(phoneDiscovery(phone)).toEqual({
      blocked: {
        code: "access_required",
        message: "Pixel asks first.",
        next: "Use computer_use. Opensteer asks the person before it starts.",
      },
    });
  });
  it.each([
    [{ phone: { ...phone.phone, state: "offline" }, heldByAnotherRun: true }, "computer_offline"],
    [{ decision: "allow" as const, heldByAnotherRun: true }, "in_use"],
    [{ decision: "refuse" as const, heldByAnotherRun: true }, "blocked_by_owner"],
    [{ phone: { ...phone.phone, computerToolEnabled: false } }, "update_required"],
  ])("uses the most specific phone blocker", (overrides, code) => {
    expect(phoneDiscovery({ ...phone, ...overrides }).blocked?.code).toBe(code);
  });
  it("tells the agent to wait for the screen-driving Mac without asking for access", () => {
    expect(
      phoneDiscovery({
        ...phone,
        phone: {
          ...phone.phone,
          name: "Work iPhone",
          definitionId: "iphone-screen",
          state: "offline",
          availability: { state: "unavailable", reason: { kind: "driver-asleep" } },
          setup: {
            location: "driver-mac",
            driverRunnerName: "Studio Mac",
            driverRunnerId: createId("runner"),
          },
        },
      }),
    ).toEqual({
      blocked: {
        code: "computer_asleep",
        message: "Studio Mac is asleep.",
        next: "Resume when it wakes, or continue other work.",
      },
    });
  });

  it("reports usable read access when the task cannot act", () => {
    expect(phoneDiscovery({ ...phone, decision: "allow" })).toEqual({ access: "read" });
    expect(phoneDiscovery({ ...phone, decision: "allow", canAct: true })).toEqual({
      access: "read-write",
    });
  });
  it("prioritizes owner blocks and device problems before usable access", () => {
    const facts = {
      app: "Notes",
      computerId: "dev_mac",
      machine: { name: "Mac", state: "offline" },
      decision: "refuse" as const,
      canAct: false,
      heldByAnotherRun: true,
    };
    expect(computerAppDiscovery(facts).blocked?.code).toBe("blocked_by_owner");
    const allowed = { ...facts, decision: "allow" as const };
    expect(computerAppDiscovery(allowed).blocked?.code).toBe("computer_offline");
    const ready = { ...allowed, machine: { ...facts.machine, state: "ready" } };
    expect(computerAppDiscovery(ready).blocked?.code).toBe("in_use");
    expect(computerAppDiscovery({ ...ready, heldByAnotherRun: false })).toEqual({ access: "read" });
    expect(
      computerAppDiscovery({ ...ready, heldByAnotherRun: false, decision: "ask" }).blocked?.code,
    ).toBe("access_required");
  });
});
