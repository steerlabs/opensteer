import { ModelSelectionSchema, type RequestSettlement } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { pausedTaskDetail, pausedTaskView } from "./paused-task.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

const modelSelection = ModelSelectionSchema.parse({
  modelId: "muse-wonder-1.0",
  options: {},
  providerId: "meta",
});
// Local times, so the words read the same in every zone the suite runs in.
const pausedAt = new Date(2026, 8, 5, 9, 0, 0);
const now = new Date(2026, 8, 5, 9, 1, 0).getTime();
const reset = new Date(2026, 8, 5, 12, 0, 0);
const thread = {
  accessMode: "auto" as const,
  continuationIdentity: null,
  environmentId: "env_1",
  harnessInstanceId: "hin_work",
  modelSelection,
};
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

const spent = account({
  observedConnections: [
    {
      connectionSlot: "primary",
      label: "Muse Code",
      status: "connected",
      usage: {
        limitReached: true,
        observedAt: new Date(pausedAt.getTime() + 5_000).toISOString(),
        windows: [{ label: "5h", resetsAt: reset.toISOString(), usedPercent: 100 }],
      },
    },
  ],
});
const spare = account({ accountName: "Muse Personal", harnessInstanceId: "hin_spare" });

const resumesAt = new Date(reset.getTime() + 30_000);

function settlement(
  authReason: "signed-out" | "usage-limit",
  extra: Partial<RequestSettlement> = {},
): RequestSettlement {
  return {
    authReason,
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
    now,
    placements: [spent, spare],
    settlement: settlement("usage-limit", { resumesAt: resumesAt.toISOString() }),
    thread,
    ...input,
  });

describe("a task paused by a usage limit", () => {
  it("says when the Home continues it, offers an account with capacity, and lets the person stop it", () => {
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    expect(view({})).toEqual({
      checkAgain: null,
      declineLabel: "Don’t continue",
      note: `Continues automatically at ${time.format(resumesAt)}.`,
      signIn: null,
      switchTo: {
        accountName: "Muse Personal",
        selection: { environmentId: "env_1", harnessInstanceId: "hin_spare", modelSelection },
      },
    });
  });

  it("waits for its person until the Home dates the reset, and offers no sign-in", () => {
    // The client's own reading dates a reset, but only the Home's time is said.
    expect(view({ placements: [spent], settlement: settlement("usage-limit") })).toMatchObject({
      declineLabel: "Dismiss",
      note: null,
      signIn: null,
      switchTo: null,
    });
  });

  it("offers no switch once the task has moved off the account", () => {
    expect(view({ thread: { ...thread, harnessInstanceId: "hin_spare" } }).switchTo).toBeNull();
  });
});

describe("a task paused signed out", () => {
  const signedOut = account({
    availability: "authentication-required",
    available: false,
    detail: "Sign in to Muse Code",
  });

  it("offers its own account's sign-in, a check again and a dismissal", () => {
    expect(
      view({ placements: [signedOut, spare], settlement: settlement("signed-out") }),
    ).toMatchObject({
      checkAgain: { harnessInstanceId: "hin_work" },
      declineLabel: "Dismiss",
      note: null,
      signIn: { buttonLabel: "Sign in", placement: { harnessInstanceId: "hin_work" } },
      switchTo: null,
    });
  });

  it("says still signed out once a check found it so", () => {
    expect(
      view({ checked: true, placements: [signedOut], settlement: settlement("signed-out") }).note,
    ).toBe("Still signed out.");
  });

  it("says why, not still signed out, when a check found the account could not be inspected", () => {
    const broken = account({
      availability: "unavailable",
      available: false,
      detail: "Muse Code is not installed",
      setupAvailable: false,
    });
    expect(
      view({ checked: true, placements: [broken], settlement: settlement("signed-out") }),
    ).toMatchObject({
      note: "Muse Work can’t start a sign-in on This Mac: Muse Code is not installed.",
      signIn: null,
    });
  });

  it("says why sign-in cannot start here, on a client that cannot run one or where it is not allowed", () => {
    expect(
      view({
        placements: [account({ ...signedOut, harnessAuthenticationAllowed: false })],
        settlement: settlement("signed-out"),
      }),
    ).toMatchObject({
      note: "Signing in to Muse Work isn’t allowed on This Mac.",
      signIn: null,
    });
    expect(
      view({ canSignIn: false, placements: [signedOut], settlement: settlement("signed-out") })
        .signIn,
    ).toBeNull();
  });

  it("asks for a message when the computer still reads the refused account as signed in", () => {
    expect(view({ placements: [account()], settlement: settlement("signed-out") }).note).toBe(
      "Muse Work is signed in here. Send a message to try again.",
    );
  });

  it("names a local sign-in by where it comes from", () => {
    const local = account({
      ...signedOut,
      setupMethods: [{ ...deviceCode, kind: "local-import" }] as never,
    });
    expect(
      view({ placements: [local], settlement: settlement("signed-out") }).signIn?.buttonLabel,
    ).toBe("Use the sign-in on This Mac");
  });
});

describe("the provider's words under a paused task", () => {
  const presentation = {
    detail: "Muse Code usage limit reached; latest reset is 2100-01-01T00:00:00.000Z",
  };
  const asked = (extra: Partial<RequestSettlement>) =>
    ({ presentation, settlement: settlement("usage-limit", extra) }) as unknown as Parameters<
      typeof pausedTaskDetail
    >[0];

  it("drops them once the Home has dated the continuation, which the line says better", () => {
    expect(pausedTaskDetail(asked({ resumesAt: resumesAt.toISOString() }))).toBeUndefined();
  });

  it("keeps them while nothing dates the limit, and for a sign-in", () => {
    expect(pausedTaskDetail(asked({}))).toBe(presentation.detail);
    expect(
      pausedTaskDetail({
        presentation,
        settlement: settlement("signed-out"),
      } as unknown as Parameters<typeof pausedTaskDetail>[0]),
    ).toBe(presentation.detail);
  });
});
