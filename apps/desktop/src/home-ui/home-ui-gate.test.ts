import { describe, expect, it } from "vitest";
import { createId } from "@opensteer/core";
import {
  DeploymentAccessSnapshotSchema,
  DesktopLocalExecutionStatusSchema,
  type DeploymentAccessSnapshot,
  type DesktopLocalExecutionStatus,
} from "@opensteer/protocol/desktop";
import { homeUiSystemUiRequired } from "./home-ui-gate.js";

const deploymentId = createId("deployment");
const runnerId = createId("runner");

function accessSnapshot(
  overrides: Partial<{
    selectedDeploymentId: typeof deploymentId | null;
    onThisComputer: boolean;
    deploymentStatus: "connected" | "connecting" | "needs-sign-in" | "authorizing" | "idle";
    accountStatus: "signed-in" | "signed-out" | "error";
    source: "account" | "manual" | "this-device";
    mainComputer: DeploymentAccessSnapshot["mainComputer"];
    reach: "ready" | "offline";
  }> = {},
): DeploymentAccessSnapshot {
  const selectedId =
    "selectedDeploymentId" in overrides ? overrides.selectedDeploymentId! : deploymentId;
  return DeploymentAccessSnapshotSchema.parse({
    account: {
      available: true,
      status: overrides.accountStatus ?? "signed-in",
    },
    deployments: selectedId
      ? [
          {
            access: overrides.onThisComputer ? "owner" : "connect",
            activeOrigin: "https://home.opensteer.invalid",
            availableActions: ["select"],
            canonicalOrigin: "http://127.0.0.1:43127",
            capabilities: [],
            failure: null,
            id: selectedId,
            kind: "personal",
            lastUsedAt: "2026-12-09T17:00:00.000Z",
            name: "Tim’s MacBook Pro",
            onThisComputer: overrides.onThisComputer ?? false,
            routes: [
              {
                kind: "direct",
                origin: "https://home.opensteer.invalid",
                selected: true,
              },
            ],
            source: overrides.source ?? "account",
            status: overrides.deploymentStatus ?? "connected",
            statusInfo: { reason: null, status: overrides.reach ?? "ready" },
          },
        ]
      : [],
    mainComputer: overrides.mainComputer,
    personalAccountLink: {
      account: null,
      deploymentId: null,
      displayName: null,
      status: "unavailable",
      unlinkStep: null,
    },
    personalSetup: null,
    revision: 1,
    selectedDeploymentId: selectedId,
  });
}

function localStatus(
  overrides: {
    platform?: "macos" | "linux" | "windows";
    state?: "none" | "active" | "waiting" | "leaving" | "removed";
    enrolled?: boolean;
    runnerId?: typeof runnerId | null;
    sessionState?: "ready" | "confirming" | "sign-in-again" | "bind-failed";
  } = {},
): DesktopLocalExecutionStatus {
  const state = overrides.state ?? "active";
  const enrolled = overrides.enrolled ?? state === "active";
  const resolvedRunnerId =
    "runnerId" in overrides ? overrides.runnerId! : state === "none" ? null : runnerId;
  return DesktopLocalExecutionStatusSchema.parse({
    available: true,
    computerName: "MacBook Pro (2)",
    deploymentId,
    membership: {
      enrolled,
      generation: 1,
      runnerId: resolvedRunnerId,
      sessionState: overrides.sessionState ?? "ready",
      state,
    },
    platform: overrides.platform ?? "macos",
    runner: {
      detail: "Connected.",
      enrolled,
      environmentId: null,
      runnerId: resolvedRunnerId,
      state: enrolled ? "running" : "disabled",
    },
    schemaVersion: 5,
  });
}

describe("homeUiSystemUiRequired", () => {
  it("admits a healthy hosting Mac or enrolled secondary Mac (including non-blocking bind states)", () => {
    expect(
      homeUiSystemUiRequired({
        access: accessSnapshot({ onThisComputer: true }),
        localStatus: null,
      }),
    ).toBe(false);
    for (const sessionState of ["ready", "bind-failed"] as const) {
      expect(
        homeUiSystemUiRequired({
          access: accessSnapshot({ onThisComputer: false }),
          localStatus: localStatus({ state: "active", sessionState }),
        }),
        sessionState,
      ).toBe(false);
    }
    expect(
      homeUiSystemUiRequired({
        access: accessSnapshot({ onThisComputer: false }),
        localStatus: localStatus({ platform: "windows", state: "active" }),
      }),
    ).toBe(false);
  });

  it("sets a Windows or Linux computer up as a device like a Mac", () => {
    for (const platform of ["windows", "linux"] as const)
      expect(
        homeUiSystemUiRequired({
          access: accessSnapshot({ onThisComputer: false }),
          localStatus: localStatus({ platform, state: "none", enrolled: false }),
        }),
        platform,
      ).toBe(true);
  });

  it("requires Standard Opensteer for blocking device states on a secondary Mac", () => {
    expect(
      homeUiSystemUiRequired({
        access: accessSnapshot({ onThisComputer: false }),
        localStatus: null,
      }),
    ).toBe(true);
    for (const state of ["none", "removed", "leaving"] as const) {
      expect(
        homeUiSystemUiRequired({
          access: accessSnapshot({ onThisComputer: false }),
          localStatus: localStatus({ state }),
        }),
        state,
      ).toBe(true);
    }
    for (const sessionState of ["confirming", "sign-in-again"] as const) {
      expect(
        homeUiSystemUiRequired({
          access: accessSnapshot({ onThisComputer: false }),
          localStatus: localStatus({ state: "active", sessionState }),
        }),
        sessionState,
      ).toBe(true);
    }
  });

  it("requires Standard Opensteer while it offers what this Mac kept of an Opensteer gone silent", () => {
    const required = (reach: "ready" | "offline", keptFrom?: string) =>
      homeUiSystemUiRequired({
        access: accessSnapshot({
          reach,
          mainComputer: {
            accountKnown: true,
            elsewhere: null,
            here: "none",
            hereName: null,
            joined: true,
            online: true,
            startNew: {
              deploymentId,
              computerName: "Cloud Computer",
              computerKind: "cloud-computer",
              lastSeenAt: "2026-12-01T12:00:00.000Z",
              ...(keptFrom ? { keptFrom } : {}),
            },
          },
        }),
        localStatus: localStatus(),
      });
    expect(required("offline", "2026-11-30T12:00:00.000Z")).toBe(true);
    expect(required("ready", "2026-11-30T12:00:00.000Z")).toBe(false);
    expect(required("offline")).toBe(false);
  });

  it("requires Standard Opensteer when no deployment is selected or an account/sign-in gate holds", () => {
    expect(
      homeUiSystemUiRequired({
        access: accessSnapshot({ selectedDeploymentId: null }),
        localStatus: null,
      }),
    ).toBe(true);
    expect(
      homeUiSystemUiRequired({
        access: accessSnapshot({ deploymentStatus: "needs-sign-in" }),
        localStatus: localStatus(),
      }),
    ).toBe(true);
    expect(
      homeUiSystemUiRequired({
        access: accessSnapshot({ accountStatus: "signed-out", onThisComputer: false }),
        localStatus: localStatus(),
      }),
    ).toBe(true);
    // Manual/self-hosted deployment without account standing stays eligible even if signed out.
    expect(
      homeUiSystemUiRequired({
        access: accessSnapshot({
          accountStatus: "signed-out",
          source: "manual",
          onThisComputer: false,
        }),
        localStatus: localStatus(),
      }),
    ).toBe(false);
  });
});
