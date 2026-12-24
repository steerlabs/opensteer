import { describe, expect, it } from "vitest";
import { phoneAvailabilityDetail } from "../computer-apps/computer-app-availability.js";
import { phoneDiscovery } from "./computer-use-discovery.js";

describe("phone display availability", () => {
  it.each(["driver-asleep", "driver-stopped"] as const)(
    "uses a connected Mac name for %s only when the caller supplies an authorized name",
    (kind) => {
      const phone = {
        attached: true,
        runnerConnected: true,
        phone: "Travel iPhone",
        status: null,
        availability: { state: "unavailable", reason: { kind } } as const,
        definitionId: "iphone-screen" as const,
      };
      expect(phoneAvailabilityDetail(phone)).toMatch(/Mac connected to Travel iPhone/u);
      expect(phoneAvailabilityDetail({ ...phone, connectedMacName: "Work Mac" })).toContain(
        "Work Mac",
      );
    },
  );

  it("keeps a detached iPhone distinct from its online Mac and never blocks on sampled lock state", () => {
    expect(
      phoneAvailabilityDetail({
        attached: true,
        runnerConnected: true,
        phone: "Travel iPhone",
        status: null,
        availability: { state: "unavailable", reason: { kind: "locked" } },
        definitionId: "iphone-screen",
      }),
    ).toBeNull();
    expect(
      phoneAvailabilityDetail({
        attached: false,
        runnerConnected: true,
        phone: "Travel iPhone",
        status: null,
        availability: { state: "unavailable", reason: { kind: "not-connected" } },
        definitionId: "iphone-screen",
      }),
    ).toContain("Travel iPhone is not connected");
    expect(
      phoneDiscovery({
        phone: {
          computerId: "dev_travel",
          name: "Travel iPhone",
          state: "offline",
          definitionId: "iphone-screen",
          availability: { state: "unavailable", reason: { kind: "not-connected" } },
          setup: {
            location: "driver-mac",
            driverRunnerId:
              "rnr_00000000-0000-4000-8000-000000000001" as import("@opensteer/core").RunnerId,
            driverRunnerName: "Work Mac",
          },
        },
        decision: "ask",
        canAct: false,
        heldByAnotherRun: false,
      }).blocked?.next,
    ).toContain("Work Mac");
  });

  it.each([
    ["driver-offline", "computer_offline", "offline"],
    ["driver-asleep", "computer_asleep", "offline"],
    ["driver-stopped", "computer_stopped", "unavailable"],
    ["not-connected", "unavailable", "offline"],
    ["driver-update-required", "update_required", "unavailable"],
    ["access-off", "permission_required", "unavailable"],
  ] as const)(
    "blocks iPhone discovery on Host-owned authority/connectivity %s before allowed access",
    (kind, code, state) => {
      const facts = {
        phone: {
          computerId: "dev_travel",
          name: "Travel iPhone",
          state,
          definitionId: "iphone-screen" as const,
          availability: { state: "unavailable" as const, reason: { kind } },
          setup: {
            location: "driver-mac" as const,
            driverRunnerId: "rnr_mac" as import("@opensteer/core").RunnerId,
            driverRunnerName: "Work Mac",
          },
        },
        decision: "allow" as const,
        canAct: true,
        heldByAnotherRun: true,
      };
      const result = phoneDiscovery(facts);
      expect(result).toEqual({
        blocked: {
          code,
          message: expect.stringContaining(
            kind === "driver-offline" || kind === "driver-asleep" || kind === "driver-stopped"
              ? "Work Mac"
              : "Travel iPhone",
          ),
          next: expect.any(String),
        },
      });
      expect(result.blocked?.next.length).toBeGreaterThan(0);
      if (kind === "not-connected" || kind === "driver-update-required")
        expect(result.blocked?.next).toContain("Work Mac");
      if (kind === "access-off")
        expect(result.blocked?.next).toContain("The person can change screen access");
      expect(phoneDiscovery({ ...facts, decision: "refuse" }).blocked?.code).toBe(
        "blocked_by_owner",
      );
      expect(phoneDiscovery({ ...facts, heldByAnotherRun: false })).toEqual(result);
    },
  );

  it.each([
    "not-connected",
    "trust-required",
    "developer-mode-required",
    "setup-required",
    "permission-required",
    "locked",
    "protected",
    "paused",
    "helper-unavailable",
    "connecting",
    "unreported",
    "runtime-failed",
    "unsupported",
  ] as const)(
    "never hard-blocks an attached iPhone on Mac-sampled %s so agents can observe/recover live",
    (kind) => {
      const base = {
        phone: {
          computerId: "dev_travel",
          name: "Travel iPhone",
          state: "unavailable",
          definitionId: "iphone-screen" as const,
          availability: { state: "unavailable" as const, reason: { kind } },
          setup: {
            location: "driver-mac" as const,
            driverRunnerId: "rnr_mac" as import("@opensteer/core").RunnerId,
            driverRunnerName: "Work Mac",
          },
        },
        decision: "allow" as const,
        canAct: true,
        heldByAnotherRun: false,
      };
      expect(phoneDiscovery(base)).toEqual({ access: "read-write" });
      expect(phoneDiscovery({ ...base, canAct: false })).toEqual({ access: "read" });
      expect(phoneDiscovery({ ...base, decision: "refuse" }).blocked?.code).toBe(
        "blocked_by_owner",
      );
      expect(phoneDiscovery({ ...base, heldByAnotherRun: true }).blocked?.code).toBe("in_use");
      expect(phoneDiscovery({ ...base, decision: "ask" }).blocked?.code).toBe("access_required");
      expect(
        phoneDiscovery({ ...base, phone: { ...base.phone, computerToolEnabled: false } }).blocked
          ?.code,
      ).toBe("update_required");
      // Also never blocks when availability is ready but operations are still unavailable (the PR #718 deadlock shape).
      expect(
        phoneDiscovery({
          ...base,
          phone: { ...base.phone, availability: { state: "ready", reason: null } },
        }),
      ).toEqual({ access: "read-write" });
    },
  );
  it("says a phone still waiting for its approval asks first", () => {
    expect(
      phoneDiscovery({
        phone: {
          computerId: "dev_travel",
          name: "Travel iPhone",
          state: "unavailable",
          definitionId: "iphone-screen",
          availability: { state: "unavailable", reason: { kind: "approval-required" } },
        },
        decision: "ask",
        canAct: false,
        heldByAnotherRun: false,
      }),
    ).toEqual({
      blocked: {
        code: "access_required",
        message: "Travel iPhone asks first.",
        next: "Use computer_use. Opensteer asks the person before it starts.",
      },
    });
  });
});
