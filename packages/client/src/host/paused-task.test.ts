import { ModelSelectionSchema, type RequestSettlement } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { pausedTaskView } from "./paused-task.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

const modelSelection = ModelSelectionSchema.parse({
  modelId: "muse-wonder-1.0",
  options: {},
  providerId: "meta",
});
const thread = { environmentId: "env_1" };
const deviceCode = {
  connectionSlot: "primary",
  kind: "device-code",
  label: "Muse Code subscription",
  methodId: "muse-subscription",
} as const;

function account(overrides: Partial<ThreadPlacementOption> = {}): ThreadPlacementOption {
  return {
    accessModes: null,
    accountName: "Muse Work",
    available: true,
    continuationIdentity: null,
    detail: "Ready",
    environmentId: "env_1",
    harnessAuthenticationAllowed: true,
    harnessInstanceId: "hin_work",
    modelSelection,
    models: [
      { displayName: "Wonder", modelId: "muse-wonder-1.0", options: [], providerId: "meta" },
    ],
    observedConnections: [{ connectionSlot: "primary", label: "Muse Code", status: "connected" }],
    setupAvailable: true,
    setupMethods: [deviceCode],
    sourceId: "meta",
    whereLabel: "This Mac",
    ...overrides,
  } as unknown as ThreadPlacementOption;
}

const spare = account({ accountName: "Muse Personal", harnessInstanceId: "hin_spare" });

function signedOutSettlement(extra: Partial<RequestSettlement> = {}): RequestSettlement {
  return {
    authReason: "signed-out",
    harnessId: "muse",
    harnessInstanceId: "hin_work",
    mode: "account-link",
    subjectKind: "home-auth",
    ...extra,
  } as RequestSettlement;
}

const view = (input: Partial<Parameters<typeof pausedTaskView>[0]>) =>
  pausedTaskView({
    canSignIn: true,
    placements: [account(), spare],
    settlement: signedOutSettlement(),
    thread,
    ...input,
  });

describe("a task paused signed out", () => {
  const signedOut = account({
    availability: "authentication-required",
    available: false,
    detail: "Sign in to Muse Code",
  });

  it("offers its own account's sign-in, a check again and a dismissal", () => {
    expect(view({ placements: [signedOut, spare] })).toMatchObject({
      checkAgain: { harnessInstanceId: "hin_work" },
      declineLabel: "Close",
      note: null,
      signIn: { buttonLabel: "Sign in", placement: { harnessInstanceId: "hin_work" } },
    });
  });

  it("says still signed out once a check found it so", () => {
    expect(view({ checked: true, placements: [signedOut] }).note).toBe("Still signed out.");
  });

  it("says why, not still signed out, when a check found the account could not be inspected", () => {
    const broken = account({
      availability: "unavailable",
      available: false,
      detail: "Muse Code is not installed",
      setupAvailable: false,
    });
    expect(view({ checked: true, placements: [broken] })).toMatchObject({
      note: "Muse Work can’t start a sign-in on This Mac: Muse Code is not installed.",
      signIn: null,
    });
  });

  it("says why sign-in cannot start here, on a client that cannot run one or where it is not allowed", () => {
    expect(
      view({ placements: [account({ ...signedOut, harnessAuthenticationAllowed: false })] }),
    ).toMatchObject({
      note: "Signing in to Muse Work isn’t allowed on This Mac.",
      signIn: null,
    });
    expect(view({ canSignIn: false, placements: [signedOut] }).signIn).toBeNull();
  });

  it("asks for a message when the computer still reads the refused account as signed in", () => {
    expect(view({ placements: [account()] }).note).toBe(
      "Muse Work is signed in here. Send a message to try again.",
    );
  });

  it("offers sign-in on the refused account even when a local check still sees a sign-in", () => {
    expect(
      view({ checked: true, placements: [spare, account({ reportedSignedOut: true })] }),
    ).toMatchObject({
      note: "The provider rejected the sign-in for Muse Work. Sign in again to continue.",
      signIn: { buttonLabel: "Sign in", placement: { harnessInstanceId: "hin_work" } },
    });
  });

  it("names a local sign-in by where it comes from", () => {
    const local = account({
      ...signedOut,
      setupMethods: [{ ...deviceCode, kind: "local-import" }] as never,
    });
    expect(view({ placements: [local] }).signIn?.buttonLabel).toBe("Use the sign-in on This Mac");
  });
});
