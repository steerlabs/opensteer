import type { TelemetryEventPayload } from "@opensteer/control-plane-protocol/telemetry";
import type { DesktopPersonalDeploymentStatus } from "@opensteer/protocol/desktop";
import { describe, expect, it } from "vitest";
import { attachPersonalBootTelemetry } from "./personal-boot-telemetry.js";

const idleComponent = { state: "stopped" as const, version: null };

function status(
  overrides: Partial<DesktopPersonalDeploymentStatus>,
): DesktopPersonalDeploymentStatus {
  return {
    schemaVersion: 1,
    canStart: true,
    components: {
      browser: idleComponent,
      host: idleComponent,
      messaging: idleComponent,
      postgresql: idleComponent,
      runner: idleComponent,
    },
    state: "stopped",
    step: null,
    deploymentId: null,
    environmentId: null,
    issue: null,
    ...overrides,
  };
}

describe("attachPersonalBootTelemetry", () => {
  it("records a single real boot attempt and ignores post-boot runtime degradation flaps", () => {
    const listeners = new Set<(next: DesktopPersonalDeploymentStatus) => void>();
    const emit = (next: DesktopPersonalDeploymentStatus) => {
      for (const listener of listeners) listener(next);
    };
    let nowMs = 1_000;
    const events: TelemetryEventPayload[] = [];

    const detach = attachPersonalBootTelemetry({
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      record: (payload) => events.push(payload),
      now: () => nowMs,
    });

    emit(status({ state: "checking", step: "checking-computer" }));
    nowMs = 2_000;
    emit(status({ state: "starting", step: "preparing-database" }));
    nowMs = 4_500;
    emit(status({ state: "ready", step: "ready" }));
    // Runtime flaps after boot (without a new checking/starting transition) must not report as boots.
    nowMs = 5_000;
    emit(
      status({
        state: "degraded",
        step: "starting-local-agents",
        issue: {
          code: "runner-unavailable",
          component: "runner",
          detail: "restarting",
          repairAction: "restart-opensteer",
        },
      }),
    );
    nowMs = 5_500;
    emit(status({ state: "ready", step: "ready" }));

    expect(events).toEqual([
      {
        name: "personal_boot",
        properties: {
          outcome: "ready",
          step: "ready",
          durationBucket: "2s_5s",
        },
      },
    ]);

    detach();
  });

  it("emits personal_boot and runtime_error on boot failure, but omits runtime_error on update-required", () => {
    const listeners = new Set<(next: DesktopPersonalDeploymentStatus) => void>();
    const emit = (next: DesktopPersonalDeploymentStatus) => {
      for (const listener of listeners) listener(next);
    };
    let nowMs = 10_000;
    const events: TelemetryEventPayload[] = [];

    const detach = attachPersonalBootTelemetry({
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      record: (payload) => events.push(payload),
      now: () => nowMs,
    });

    emit(status({ state: "starting", step: "preparing-database" }));
    nowMs = 17_000;
    emit(
      status({
        state: "repair-required",
        step: "preparing-database",
        issue: {
          code: "database-unavailable",
          component: "postgresql",
          detail: "/Users/alice/pg.log",
          repairAction: "open-diagnostics",
        },
      }),
    );

    // Next boot hits update-required: emit personal_boot but NOT runtime_error.
    nowMs = 20_000;
    emit(status({ state: "checking", step: "checking-computer" }));
    nowMs = 21_000;
    emit(status({ state: "update-required", step: "checking-computer" }));

    expect(events).toEqual([
      {
        name: "personal_boot",
        properties: {
          outcome: "repair-required",
          step: "preparing-database",
          durationBucket: "5s_15s",
          issueCode: "database-unavailable",
          issueComponent: "postgresql",
        },
      },
      {
        name: "runtime_error",
        properties: {
          component: "postgresql",
          code: "personal_boot_failed",
        },
      },
      {
        name: "personal_boot",
        properties: {
          outcome: "update-required",
          step: "checking-computer",
          durationBucket: "lt_2s",
        },
      },
    ]);

    detach();
  });
});
