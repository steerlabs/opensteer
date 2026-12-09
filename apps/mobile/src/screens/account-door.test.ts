import { ClientOperationError } from "@opensteer/client/connections";
import { DeploymentIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import type { DeploymentRow } from "../client/deployment-rows.js";
import {
  accountFlowCanContinue,
  accountDoorPresentation,
  accountSignInFailureText,
  deploymentCanOpen,
  deploymentOpenLabel,
  deploymentsPresentation,
  eligibleSingletonDeployment,
} from "./account-door.js";

function row(input: Partial<DeploymentRow> = {}): DeploymentRow {
  return {
    accountManaged: true,
    deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
    kindLabel: "Mac",
    name: "Tim's MacBook Pro",
    origin: "https://mac.example.com",
    signIn: null,
    status: "signed-in",
    verification: null,
    ...input,
  };
}

describe("Deployments presentation", () => {
  it("auto-opens only one eligible row", () => {
    const eligible = row();
    const blocked = row({
      deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000002"),
      status: "update-required",
      verification: "host-too-old",
    });
    expect(eligibleSingletonDeployment([eligible, blocked])).toBe(eligible);
    expect(eligibleSingletonDeployment([eligible, row({ name: "Studio" })])).toBeNull();
    expect(eligibleSingletonDeployment([blocked])).toBeNull();
  });

  it("shows welcome when signed out with zero rows", () => {
    expect(
      deploymentsPresentation({
        directoryStatus: "idle",
        hasAccountIdentity: false,
        signInRequired: true,
        rows: [],
        unavailableCount: 0,
      }),
    ).toBe("welcome");
  });

  it("shows opening while signed-in directory is loading or when exactly one openable entry exists", () => {
    expect(
      deploymentsPresentation({
        directoryStatus: "loading",
        hasAccountIdentity: true,
        signInRequired: true,
        rows: [],
        unavailableCount: 0,
      }),
    ).toBe("opening");

    // One account-managed entry
    expect(
      deploymentsPresentation({
        directoryStatus: "ready",
        hasAccountIdentity: true,
        signInRequired: true,
        rows: [row()],
        unavailableCount: 0,
      }),
    ).toBe("opening");

    // One legacy non-account stored entry in a build with no account service
    expect(
      deploymentsPresentation({
        directoryStatus: "idle",
        hasAccountIdentity: false,
        rows: [row({ accountManaged: false })],
        signInRequired: false,
        unavailableCount: 0,
      }),
    ).toBe("opening");
  });

  it("welcomes a signed-out phone whatever it has saved", () => {
    for (const rows of [[row({ accountManaged: false })], [row(), row({ name: "Studio" })]]) {
      expect(
        deploymentsPresentation({
          directoryStatus: "idle",
          hasAccountIdentity: false,
          rows,
          signInRequired: true,
          unavailableCount: 0,
        }),
      ).toBe("welcome");
    }
  });

  it("shows signed-in-empty when signed in with zero entries and a ready directory", () => {
    expect(
      deploymentsPresentation({
        directoryStatus: "ready",
        hasAccountIdentity: true,
        signInRequired: true,
        rows: [],
        unavailableCount: 0,
      }),
    ).toBe("signed-in-empty");
  });

  it("shows unreachable when signed in with zero rows and an unreachable computer or directory error", () => {
    expect(
      deploymentsPresentation({
        directoryStatus: "ready",
        hasAccountIdentity: true,
        signInRequired: true,
        rows: [],
        unavailableCount: 1,
      }),
    ).toBe("unreachable");
    expect(
      deploymentsPresentation({
        directoryStatus: "error",
        hasAccountIdentity: true,
        signInRequired: true,
        rows: [],
        unavailableCount: 0,
      }),
    ).toBe("unreachable");
  });

  it("lists entries when more than one openable entry is still held", () => {
    const first = row();
    const second = row({
      deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000002"),
      name: "Cloud Computer",
    });
    expect(
      deploymentsPresentation({
        directoryStatus: "ready",
        hasAccountIdentity: true,
        signInRequired: true,
        rows: [first, second],
        unavailableCount: 0,
      }),
    ).toBe("list");
  });
});

describe("deployment row action", () => {
  it.each(["unverified", "update-required"] as const)(
    "turns %s into an explanation instead of a selection",
    (status) => {
      const blocked = row({
        status,
        verification: status === "unverified" ? "identity-mismatch" : "client-too-old",
      });
      expect(deploymentCanOpen(blocked)).toBe(false);
      expect(deploymentOpenLabel(blocked)).toBe("Show why Tim's MacBook Pro cannot open");
    },
  );
});

describe("Account flow continuation", () => {
  const current = {
    active: true,
    currentGeneration: 3,
    currentSelection: "deployment-a",
    expectedGeneration: 3,
    expectedSelection: "deployment-a",
  } as const;

  it("continues only while its screen, generation and selection are current", () => {
    expect(accountFlowCanContinue(current)).toBe(true);
  });

  it.each([
    ["dismissed", { active: false }],
    ["superseded", { currentGeneration: 4 }],
    ["selection changed", { currentSelection: "deployment-b" }],
  ] as const)("stops when the flow is %s", (_reason, change) => {
    expect(accountFlowCanContinue({ ...current, ...change })).toBe(false);
  });
});

describe("Account sign-in failure wording", () => {
  it("reports cancellation clearly instead of dropping it", () => {
    expect(
      accountSignInFailureText(
        new ClientOperationError("Sign-in was cancelled.", "blocked", {
          code: "cancelled",
          kind: "cancelled",
          provenance: "local",
          reason: "cancelled",
          retryable: false,
        }),
      ),
    ).toBe("Sign-in was cancelled.");
  });

  it("keeps generic failures plain without leaking raw details", () => {
    expect(accountSignInFailureText(new Error("ECONNREFUSED 127.0.0.1"))).toBe(
      "Couldn't sign in to your Opensteer account.",
    );
  });
});

it("keeps secure-storage sign-in failures readable", () => {
  expect(
    accountDoorPresentation(
      {
        available: false,
        detail: "SecureStore unavailable",
        identity: null,
        status: "error",
      },
      false,
    ),
  ).toMatchObject({
    disabled: true,
    title: "Sign in",
    description: "Opensteer couldn't save your sign-in on this phone. Try again.",
  });
});
