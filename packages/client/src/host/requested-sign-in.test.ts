import { describe, expect, it } from "vitest";
import { requestedSignIn, signInUnavailable } from "./harness-authentication.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

const goal = {
  type: "harness.authentication.begin",
  environmentId: "env_1",
  harnessInstanceId: "hin_1",
  connectionSlot: "primary",
} as unknown as Parameters<typeof requestedSignIn>[1];

const deviceCode = {
  connectionSlot: "primary",
  detail: "Approve the device code in a browser.",
  kind: "device-code",
  label: "Muse Code subscription",
  methodId: "muse-subscription",
} as const;

function placement(overrides: Partial<ThreadPlacementOption> = {}): ThreadPlacementOption {
  return {
    accountName: "Muse Code",
    available: false,
    detail: "Sign in to Muse Code or add a Meta API key",
    environmentId: "env_1",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: "hin_1",
    setupAvailable: true,
    setupMethods: [deviceCode],
    whereLabel: "This Mac",
    ...overrides,
  } as ThreadPlacementOption;
}

describe("a requested sign-in", () => {
  it("targets the exact account, never another one on the computer", () => {
    const other = placement({ harnessInstanceId: "hin_2", accountName: "Other" });
    const target = requestedSignIn([other, placement()], goal);
    expect(target).toMatchObject({
      label: "Sign in to Muse Code",
      placement: { harnessInstanceId: "hin_1" },
      request: { connectionSlot: "primary", useLocalSignIn: false },
    });
    expect(signInUnavailable([other, placement()], goal)).toBeNull();
  });

  it("says in one line why it cannot start here", () => {
    expect(requestedSignIn([], goal)).toBeNull();
    expect(signInUnavailable([], goal)).toBe("This account is no longer set up in Opensteer.");
    expect(signInUnavailable([placement({ harnessAuthenticationAllowed: false })], goal)).toBe(
      "Signing in to Muse Code isn’t allowed on This Mac.",
    );
    // The engine's own reason is what the person can act on.
    expect(
      signInUnavailable(
        [
          placement({
            setupAvailable: false,
            setupMethods: [],
            detail:
              "Muse Code is not installed. Install it from https://dev.meta.ai/docs/muse-code",
          }),
        ],
        goal,
      ),
    ).toBe(
      "Muse Code can’t start a sign-in on This Mac: Muse Code is not installed. Install it from https://dev.meta.ai/docs/muse-code.",
    );
    expect(
      signInUnavailable(
        [placement({ setupAvailable: false, setupMethods: [], available: true, detail: "Ready" })],
        goal,
      ),
    ).toBe("Muse Code is signed in.");
  });

  it("offers nothing for a usage limit, which may need a different account", () => {
    const settlement = {
      mode: "account-link",
      subjectKind: "home-auth",
      harnessId: "muse",
      harnessInstanceId: "hin_1",
      authReason: "usage-limit",
    } as const;
    expect(requestedSignIn([placement()], settlement as never)).toBeNull();
    expect(signInUnavailable([placement()], settlement as never)).toBeNull();
  });
});
