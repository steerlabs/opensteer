// @vitest-environment happy-dom

import { createId } from "@opensteer/core";
import {
  DeploymentAccessSnapshotSchema,
  type DeploymentAccessFailure,
  type DeploymentConnectionAction,
  type DeploymentConnectionStatus,
  type DeploymentAccessSnapshot,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  DeploymentOperation,
  deploymentMutationsBlockedReason,
  deploymentOperationPresentation,
} from "./deployment-operation.js";
import { PopUpProvider } from "./pop-up.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("the one foreground operation", () => {
  it("stands as a failure with its reason and one way on, and gives up on it once closed", async () => {
    const failed = snapshot({
      actions: ["retry", "cancel"],
      failure: {
        code: "link-journal-unusable",
        detail: "The Account link records disagree.",
        retryable: true,
      },
      repairLink: true,
      status: "offline",
    });
    expect(deploymentOperationPresentation(failed)).toMatchObject({
      canRepairLink: true,
      canRetry: true,
      failed: true,
    });
    const host = bridge();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    try {
      await act(async () =>
        root.render(
          <PopUpProvider>
            <DeploymentOperation bridge={host} snapshot={failed} />
          </PopUpProvider>,
        ),
      );
      const card = document.querySelector<HTMLElement>('.pop-up[role="alert"]')!;
      expect(card.textContent).toContain("Couldn’t open Test deployment");
      expect(card.textContent).toContain("The Account link records disagree.");
      expect(card.querySelector(".pop-up__action")?.textContent).toBe("Repair sign-in");
      await act(async () => card.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
      expect(host.cancel).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
      document.body.replaceChildren();
    }
  });

  it("never offers a control the machine would refuse", () => {
    const noIntents = snapshot({
      actions: [],
      failure: { code: "host-unavailable", detail: "It did not answer.", retryable: false },
      status: "offline",
    });

    expect(deploymentOperationPresentation(noIntents)).toMatchObject({
      canCancel: false,
      canRepairLink: false,
      canRetry: false,
    });
  });

  it("explains the refusal every other mutating control is under", () => {
    expect(
      deploymentMutationsBlockedReason(
        snapshot({
          status: "connecting",
        }),
      ),
    ).toBe("Opening Test deployment. Wait for it to finish.");
    expect(
      deploymentMutationsBlockedReason(
        snapshot({
          failure: { code: "x", detail: "It did not answer.", retryable: true },
          status: "offline",
        }),
      ),
    ).toBe("Opening Test deployment needs attention. Try again or cancel it first.");
  });
});

function bridge(): OpensteerDesktopBridge {
  return {
    cancel: vi.fn(async () => undefined),
    linkPersonal: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
  } as unknown as OpensteerDesktopBridge;
}

function snapshot(input: {
  readonly actions?: readonly DeploymentConnectionAction[];
  readonly failure?: DeploymentAccessFailure | null;
  readonly repairLink?: boolean;
  readonly status?: DeploymentConnectionStatus;
}): DeploymentAccessSnapshot {
  const deploymentId = createId("deployment");
  return DeploymentAccessSnapshotSchema.parse({
    account: { available: true, status: "signed-in" },
    deployments: input.status
      ? [
          {
            access: "native",
            activeOrigin: "https://test.example.com",
            availableActions: input.actions ?? [],
            canonicalOrigin: "https://test.example.com",
            failure: input.failure ?? null,
            id: deploymentId,
            kind: "personal",
            lastUsedAt: null,
            name: "Test deployment",
            onThisComputer: false,
            routes: [{ kind: "canonical", origin: "https://test.example.com", selected: true }],
            source: "manual",
            status: input.status,
            statusInfo: { reason: null, status: "ready" },
          },
        ]
      : [],
    directoryFailure: null,
    personalAccountLink: {
      account: null,
      deploymentId,
      displayName: null,
      status: input.repairLink ? "needs-repair" : "unlinked",
      unlinkStep: null,
    },
    personalSetup: null,
    revision: 2,
    selectedDeploymentId: input.status ? deploymentId : null,
    unavailable: [],
  });
}
