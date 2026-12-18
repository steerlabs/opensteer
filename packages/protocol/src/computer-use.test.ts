import { TabCommandSchema } from "./tabs.js";
import {
  computerUseBridgePasswordsResults,
  computerUseRequestMayHaveEffect,
} from "./computer-use.js";
import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
it.each([
  ["windows", {}, false, true],
  ["bind", { windowId: null }, false, true],
  ["windows", { noLaunch: true }, false, false],
  ["bind", { windowId: null, noLaunch: true }, false, false],
  ["session.windows", {}, false, true],
  ["session.bind", {}, false, true],
  ["session.windowsExisting", {}, false, false],
  ["session.bindExisting", {}, false, false],
  ["observe", {}, true, true],
  ["observe", {}, false, false],
  ["iphone.session.open", {}, false, true],
] as const)(
  "classifies the possible effect of %s %j (phone hold: %s)",
  (method, params, hold, expected) => {
    expect(computerUseRequestMayHaveEffect(method, params, hold)).toBe(expected);
  },
);
import {
  ComputerAppIdentitySchema,
  ComputerUseActParamsSchema,
  ComputerUseHelloParamsSchema,
  ComputerUseHelloResultSchema,
  ComputerUsePermissionsResultSchema,
  WindowInfoSchema,
  OwnerWindowInfoSchema,
  ComputerUseSessionWindowsParamsSchema,
  ComputerUseSessionBindParamsSchema,
  ComputerUseActResultSchema,
  ComputerUseActionSchema,
  ComputerUseActionsSchema,
  ComputerUseBridgeFrameSchema,
  ComputerUseErrorCodeSchema,
  ComputerUseHelperEnvelopeSchema,
  ComputerUseHelperMethodSchema,
  ComputerUseObservationSchema,
  ComputerUseScreenshotSchema,
  ComputerUseSessionActParamsSchema,
  ComputerUseSessionObserveParamsSchema,
  ComputerUseSessionOpenParamsSchema,
  ComputerUseSessionOpenResultSchema,
  ComputerUseSessionParamsSchema,
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseInstalledAppsResultSchema,
  computerAppIdentityKey,
  computerUseHelperProtocolVersion,
  computerUseHelperResults,
  computerUseMaxActions,
  computerUseMaxTimeoutMs,
  computerUsePerformedMaxLength,
  computerUseScreenshotMaxLongSide,
  computerUseScreenshotMaxPixels,
  computerUseTreeMaxBytes,
} from "./computer-use.js";
import { ComputerViewSchema, macOwnerViewVersion } from "./computer-view.js";
import { macWindowVideoParams } from "./mac-window-video.js";
import { runnerSupportsComputerUse } from "./runner.js";
import {
  HostToIntegrationsModuleMessageSchema,
  IntegrationsModuleEventSchema,
} from "./computer-apps.js";

const identity = {
  bundleId: "com.apple.Notes",
  displayName: "Notes",
  teamId: null,
} as const;

const sessionId = "cus_00000000-0000-4000-8000-000000000001";
/** The app one call targets, as every observe and act now carries it. */
const target = { access: "read-write", identity } as const;

const observation = {
  app: identity,
  capturedAt: "2026-09-21T12:00:00.000Z",
  elementCount: 2,
  focusChanged: false,
  geometry: { width: 900, height: 600 },
  snapshot: "obs-1",
  windows: [],
  blockedBy: [],
  alone: false,
  screenshot: null,
  tree: '[0] window "Notes" (0,0 900x600)\n  [1] button "New" (12,40 64x24)',
  truncated: false,
  window: {
    ref: "window-1",
    windowId: "win_00000000-0000-4000-8000-000000000042",
    frame: { height: 600, width: 900, x: 120, y: 80 },
    scale: 2,
    title: "Notes",
  },
} as const;

const fence = {
  auxiliaryStreamId: "rax_00000000-0000-4000-8000-000000000001",
  bootId: "rbt_00000000-0000-4000-8000-000000000002",
  connectionGeneration: 1,
  connectionId: "rcn_00000000-0000-4000-8000-000000000003",
  connectionLeaseId: "rls_00000000-0000-4000-8000-000000000004",
  module: "integrations",
  runnerId: createId("runner"),
} as const;

const runId = createId("run");

describe("computer app identity", () => {
  it("keys an approval by the lowercased bundle id and refuses an unusable one", () => {
    expect(computerAppIdentityKey(ComputerAppIdentitySchema.parse(identity))).toBe(
      "com.apple.notes",
    );
    expect(
      computerAppIdentityKey(
        ComputerAppIdentitySchema.parse({ ...identity, bundleId: "COM.APPLE.NOTES" }),
      ),
    ).toBe("com.apple.notes");

    expect(ComputerAppIdentitySchema.safeParse({ ...identity, teamId: "ABCDE12345" }).success).toBe(
      true,
    );
    // Ten of the team alphabet, and nothing else: a lowercased or shortened
    // team would name a different signer than the one macOS reports.
    expect(ComputerAppIdentitySchema.safeParse({ ...identity, teamId: "abcde12345" }).success).toBe(
      false,
    );
    expect(ComputerAppIdentitySchema.safeParse({ ...identity, teamId: "ABCDE1234" }).success).toBe(
      false,
    );
    // A NUL cannot survive the C string the Mac resolves the app with.
    expect(
      ComputerAppIdentitySchema.safeParse({ ...identity, bundleId: "com.apple\0.Notes" }).success,
    ).toBe(false);
    expect(ComputerAppIdentitySchema.safeParse({ ...identity, displayName: "" }).success).toBe(
      false,
    );
    expect(ComputerAppIdentitySchema.safeParse({ ...identity, extra: true }).success).toBe(false);
  });
});

describe("computer use actions", () => {
  it("fills the defaults a click leaves out and refuses an unknown action", () => {
    expect(ComputerUseActionSchema.parse({ target: { index: 12 }, type: "click" })).toEqual({
      button: "left",
      count: 1,
      target: { index: 12 },
      type: "click",
    });
    expect(
      ComputerUseActionSchema.parse({
        button: "right",
        count: 2,
        target: { x: 40, y: 12 },
        type: "click",
      }),
    ).toEqual({ button: "right", count: 2, target: { x: 40, y: 12 }, type: "click" });

    expect(ComputerUseActionSchema.safeParse({ type: "drag" }).success).toBe(false);
    expect(ComputerUseActionSchema.safeParse({ type: "launch", app: "Notes" }).success).toBe(false);
    // A target is one thing or the other; naming both is two targets.
    expect(
      ComputerUseActionSchema.safeParse({ target: { index: 1, x: 2, y: 3 }, type: "click" })
        .success,
    ).toBe(false);
    expect(
      ComputerUseActionSchema.safeParse({ count: 4, target: { index: 1 }, type: "click" }).success,
    ).toBe(false);
    expect(ComputerUseActionSchema.safeParse({ ms: 5_001, type: "wait" }).success).toBe(false);
    expect(ComputerUseActionSchema.safeParse({ text: "", type: "type" }).success).toBe(false);
  });

  it("bounds a batch at both ends", () => {
    expect(ComputerUseActionsSchema.safeParse([]).success).toBe(false);
    expect(
      ComputerUseActionsSchema.safeParse(
        Array.from({ length: 32 }, () => ({ keys: "cmd+s", type: "key" })),
      ).success,
    ).toBe(true);
    expect(
      ComputerUseActionsSchema.safeParse(
        Array.from({ length: 33 }, () => ({ keys: "cmd+s", type: "key" })),
      ).success,
    ).toBe(false);
  });

  it("requires an explicit window and nullable snapshot and rejects launch", () => {
    const actions = [{ keys: "cmd+s", type: "key" }];
    expect(
      ComputerUseActParamsSchema.parse({ actions, window: "window-1", snapshot: null }),
    ).toEqual({ actions, window: "window-1", snapshot: null });
    for (const snapshot of [undefined, ""]) {
      expect(
        ComputerUseActParamsSchema.safeParse({ actions, window: "window-1", snapshot }).success,
      ).toBe(false);
      expect(
        ComputerUseSessionActParamsSchema.safeParse({
          actions,
          snapshot,
          window: "window-1",
          app: target,
          sessionId,
        }).success,
      ).toBe(false);
    }
    expect(ComputerUseActParamsSchema.safeParse({ actions, snapshot: null }).success).toBe(false);
    expect(
      ComputerUseActParamsSchema.safeParse({
        actions,
        window: "window-1",
        snapshot: null,
        observationId: "legacy",
      }).success,
    ).toBe(false);
    expect(ComputerUseActionSchema.safeParse({ type: "launch" }).success).toBe(false);
    for (const x of [-1, 1.5])
      expect(
        ComputerUseActionSchema.safeParse({ type: "click", target: { x, y: 1 } }).success,
      ).toBe(false);
  });
});

describe("computer use observation", () => {
  it("round-trips a full snapshot and refuses a tree measured past its budget", () => {
    expect(ComputerUseObservationSchema.parse(observation)).toEqual(observation);
    expect(ComputerUseObservationSchema.safeParse({ ...observation, window: null }).success).toBe(
      false,
    );

    // The cap is bytes, not characters: a tree of astral characters is inside
    // the length bound and well past the budget the frame is measured in.
    const astral = "\u{1F5A5}".repeat(computerUseTreeMaxBytes / 4 + 1);
    expect(astral.length).toBeLessThanOrEqual(computerUseTreeMaxBytes);
    expect(ComputerUseObservationSchema.safeParse({ ...observation, tree: astral }).success).toBe(
      false,
    );
    expect(
      ComputerUseObservationSchema.safeParse({
        ...observation,
        tree: "a".repeat(computerUseTreeMaxBytes + 1),
      }).success,
    ).toBe(false);

    // Nothing here is a difference from anything, so the fields that once said
    // so are refused rather than quietly ignored.
    expect(ComputerUseObservationSchema.safeParse({ ...observation, diff: true }).success).toBe(
      false,
    );
    expect(
      ComputerUseObservationSchema.safeParse({
        ...observation,
        screenshot: {
          base64: "AAAA",
          height: 600,
          mime: "image/png",
          origin: { x: 0, y: 0 },
          width: 900,
        },
      }).success,
    ).toBe(false);
  });
});

describe("computer use errors", () => {
  it("names every refusal the helper and the Host can produce", () => {
    expect(ComputerUseErrorCodeSchema.options).toEqual([
      "device-access-off",
      "device-offline",
      "permission-required",
      "app-not-allowed",
      "app-not-found",
      "app-not-running",
      "no-session",
      "busy",
      "owner-in-control",
      "stale-observation",
      "stopped-by-user",
      "unsupported",
      "failed",
      "outcome-unknown",
      "delivery-unconfirmed",
      "incompatible-version",
    ]);
    expect(ComputerUseErrorCodeSchema.safeParse("invalid-arguments").success).toBe(false);
  });
});

describe("action outcomes", () => {
  it("returns receipts without observing and retains partial progress on failure", () => {
    const performed = ['Clicked "Save"', 'Typed "Venue shortlist" into "Title"'];
    expect(ComputerUseActResultSchema.parse({ error: null, performed })).toEqual({
      error: null,
      performed,
    });
    expect(
      ComputerUseActResultSchema.safeParse({ error: null, observation, performed }).success,
    ).toBe(false);
    const error = { code: "busy", message: "The person is using the app." };
    expect(ComputerUseActResultSchema.parse({ error, performed: performed.slice(0, 1) })).toEqual({
      error,
      performed: performed.slice(0, 1),
    });
    expect(
      ComputerUseActResultSchema.safeParse({
        error: { code: "stale-observation", message: "Observe this window again." },
        performed,
      }).success,
    ).toBe(false);
  });

  it("names each completed action in a bounded, non-empty description", () => {
    const result = (performed: unknown) =>
      ComputerUseActResultSchema.safeParse({ error: null, performed }).success;
    expect(result([])).toBe(true);
    expect(result([""])).toBe(false);
    expect(result(["x".repeat(computerUsePerformedMaxLength + 1)])).toBe(false);
    expect(result(Array.from({ length: computerUseMaxActions + 1 }, () => "Pressed ⌘S"))).toBe(
      false,
    );
    expect(
      ComputerUseActResultSchema.safeParse({ completedActions: 1, error: null, observation })
        .success,
    ).toBe(false);
  });
});

describe("computer use helper protocol", () => {
  it("pairs a result schema with every method the helper answers", () => {
    expect(Object.keys(computerUseHelperResults).sort()).toEqual(
      [...ComputerUseHelperMethodSchema.options].sort(),
    );
  });

  it("round-trips requests, answers, refusals and events", () => {
    const hello = {
      id: 1,
      method: "hello",
      params: { clientVersion: "0.1.79", protocolVersion: computerUseHelperProtocolVersion },
    } as const;
    const act = {
      id: 2,
      method: "session.act",
      params: {
        actions: [{ button: "left", count: 1, target: { index: 3 }, type: "click" }],
        app: target,
        window: "window-1",
        snapshot: "obs-1",
        sessionId,
      },
      timeoutMs: 30_000,
    } as const;
    const nextAct = {
      id: 3,
      method: "session.act",
      params: {
        actions: [{ target: { index: 4 }, text: "Agenda", type: "type" }],
        app: target,
        window: "window-1",
        snapshot: "obs-1",
        sessionId,
      },
    } as const;
    const answer = {
      id: 2,
      result: { error: null, performed: ['Clicked "Save"'] },
    } as const;
    const refusal = {
      error: { code: "stale-observation", message: "Observe Notes again before acting." },
      id: 2,
    } as const;
    const stopped = { event: "session.stopped", params: { reason: "user", sessionId } } as const;

    for (const frame of [hello, act, nextAct, answer, refusal, stopped]) {
      expect(ComputerUseHelperEnvelopeSchema.parse(frame)).toEqual(frame);
    }
    expect(computerUseHelperResults["session.act"].parse(answer.result)).toEqual(answer.result);

    // A hello whose params belong to another method is not a hello.
    expect(
      ComputerUseHelperEnvelopeSchema.safeParse({ id: 1, method: "hello", params: { sessionId } })
        .success,
    ).toBe(false);
    expect(
      ComputerUseHelperEnvelopeSchema.safeParse({ id: 3, method: "session.stop" }).success,
    ).toBe(false);
    // Neither a result nor a refusal may also be the other.
    expect(
      ComputerUseHelperEnvelopeSchema.safeParse({
        error: { code: "failed", message: "No." },
        id: 2,
        result: null,
      }).success,
    ).toBe(false);
  });

  it("carries the helper's methods over the bridge, minus the handshake", () => {
    const request = {
      id: 7,
      kind: "request",
      method: "session.observe",
      params: { app: target, window: "window-1", includeScreenshot: true, sessionId },
      timeoutMs: 29_500,
    } as const;
    const response = { id: 7, kind: "response", result: { observation } } as const;
    const event = {
      event: "session.stopped",
      kind: "event",
      params: { reason: "user", sessionId },
    } as const;

    for (const frame of [request, response, event]) {
      expect(ComputerUseBridgeFrameSchema.parse(frame)).toEqual(frame);
    }
    // The version handshake is desktop main's business with the helper.
    expect(ComputerUseBridgeFrameSchema.safeParse({ ...request, method: "hello" }).success).toBe(
      false,
    );
  });
});

describe("computer use on the integrations stream", () => {
  const computerUse = {
    ...fence,
    access: "read-write",
    app: identity,
    operation: "act",
    params: { actions: [{ keys: "cmd+s", type: "key" }], window: "window-1", snapshot: "obs-1" },
    requestId: "computer-use-1",
    runId,
    sessionId,
    threadTitle: "Plan the offsite",
    timeoutMs: 30_000,
    type: "host.integrations.computer-use",
  } as const;

  it("preserves an unconfirmed stop from the desktop bridge to the Home", () => {
    const event = {
      event: "session.stopped",
      params: { reason: "app-quit", sessionId, unconfirmed: true },
    } as const;
    const bridge = { kind: "event", ...event };
    const runner = { ...fence, type: "runner.integrations.computer-use-event", event };
    expect(ComputerUseBridgeFrameSchema.parse(bridge)).toEqual(bridge);
    expect(IntegrationsModuleEventSchema.parse(runner)).toEqual(runner);
  });

  it("round-trips the frame pair beside invoke and result", () => {
    expect(HostToIntegrationsModuleMessageSchema.parse(computerUse)).toEqual(computerUse);
    // Required so every sender states it; null is an untitled Thread.
    expect(
      HostToIntegrationsModuleMessageSchema.safeParse({ ...computerUse, threadTitle: null })
        .success,
    ).toBe(true);
    const { threadTitle: _threadTitle, ...untitled } = computerUse;
    expect(HostToIntegrationsModuleMessageSchema.safeParse(untitled).success).toBe(false);

    const result = {
      ...fence,
      requestId: "computer-use-1",
      result: { kind: "ok", value: { observation } },
      type: "runner.integrations.computer-use-result",
    } as const;
    expect(IntegrationsModuleEventSchema.parse(result)).toEqual(result);

    const refused = {
      ...fence,
      requestId: "computer-use-1",
      result: {
        code: "busy",
        kind: "error",
        message: "Alex is using Notes. Observe it again before acting.",
      },
      type: "runner.integrations.computer-use-result",
    } as const;
    expect(IntegrationsModuleEventSchema.parse(refused)).toEqual(refused);
  });

  /**
   * The app and the access are the Host's resolution of a connection and a
   * grant, so the two operations that name one app must carry both, and the
   * three that are about the Mac must carry neither.
   */
  it("binds the app and the access to exactly the operations that name one app", () => {
    expect(
      HostToIntegrationsModuleMessageSchema.safeParse({ ...computerUse, app: null }).success,
    ).toBe(false);
    expect(
      HostToIntegrationsModuleMessageSchema.safeParse({ ...computerUse, access: null }).success,
    ).toBe(false);
    expect(
      HostToIntegrationsModuleMessageSchema.safeParse({
        ...computerUse,
        access: null,
        app: null,
        operation: "installed_apps",
        params: {},
      }).success,
    ).toBe(true);
    expect(
      HostToIntegrationsModuleMessageSchema.safeParse({
        ...computerUse,
        operation: "permissions",
        params: {},
      }).success,
    ).toBe(false);
  });

  it("refuses a computer-use answer that does not fit the integrations frame", () => {
    expect(
      IntegrationsModuleEventSchema.safeParse({
        ...fence,
        requestId: "computer-use-1",
        result: {
          kind: "ok",
          value: { observation: { ...observation, tree: "a".repeat(1_024 * 1_024) } },
        },
        type: "runner.integrations.computer-use-result",
      }).success,
    ).toBe(false);
  });
});

describe("the Mac computer use helper protocol", () => {
  it("requires an explicit single permission on the current wire protocol", () => {
    const request = { id: 1, method: "permissions.request" };
    for (const pane of ["screen-recording", "accessibility"]) {
      expect(ComputerUseHelperEnvelopeSchema.parse({ ...request, params: { pane } })).toEqual({
        ...request,
        params: { pane },
      });
    }
    for (const params of [{}, { pane: "all" }, { pane: "screen-recording", extra: true }]) {
      expect(ComputerUseHelperEnvelopeSchema.safeParse({ ...request, params }).success).toBe(false);
    }
  });

  it("opens a session as bookkeeping only, naming no app", () => {
    expect(computerUseHelperProtocolVersion).toBe(13);
    // The app set a session once declared is gone: a list on the open, or on
    // its answer, is a frame from protocol 2 and is refused.
    expect(
      ComputerUseSessionOpenParamsSchema.safeParse({
        apps: [target],
        sessionId,
        threadTitle: null,
      }).success,
    ).toBe(false);
    expect(ComputerUseSessionOpenResultSchema.parse({ sessionId })).toEqual({ sessionId });
    expect(
      ComputerUseSessionOpenResultSchema.safeParse({ apps: [target], sessionId }).success,
    ).toBe(false);
  });

  it("negotiates secure cleanup metadata without changing legacy session shapes", () => {
    const lockedUseConsole = { loginId: 7, userId: 501 };
    expect(
      ComputerUseSessionOpenParamsSchema.parse({
        allowLockedUse: true,
        cleanupVersion: 1,
        sessionId,
        threadTitle: null,
      }),
    ).toEqual({ allowLockedUse: true, cleanupVersion: 1, sessionId, threadTitle: null });
    expect(
      ComputerUseSessionOpenResultSchema.parse({
        lockedUse: true,
        lockedUseConsole,
        sessionId,
      }),
    ).toEqual({ lockedUse: true, lockedUseConsole, sessionId });
    expect(
      ComputerUseSessionOpenResultSchema.safeParse({ lockedUse: true, sessionId }).success,
    ).toBe(false);
    expect(
      ComputerUseSessionParamsSchema.parse({
        cleanupVersion: 1,
        requireSecureRelock: true,
        lockedUseConsole,
        sessionId,
      }),
    ).toEqual({ cleanupVersion: 1, requireSecureRelock: true, lockedUseConsole, sessionId });
    expect(
      ComputerUseSessionParamsSchema.safeParse({
        cleanupVersion: 1,
        requireSecureRelock: true,
        sessionId,
      }).success,
    ).toBe(false);
    expect(
      ComputerUseSessionParamsSchema.safeParse({
        requireSecureRelock: true,
        lockedUseConsole,
        sessionId,
      }).success,
    ).toBe(false);
    for (const lockedUseConsole of [
      { loginId: -1, userId: 501 },
      { loginId: 1.5, userId: 501 },
      { loginId: 7, userId: 0x1_0000_0000 },
    ])
      expect(
        ComputerUseSessionParamsSchema.safeParse({
          cleanupVersion: 1,
          requireSecureRelock: true,
          lockedUseConsole,
          sessionId,
        }).success,
      ).toBe(false);
    expect(computerUseHelperResults["session.close"].parse({})).toEqual({});
    expect(computerUseHelperResults["session.close"].parse({ cleanupConfirmed: true })).toEqual({
      cleanupConfirmed: true,
    });
    expect(
      computerUseHelperResults["session.close"].safeParse({ cleanupConfirmed: false }).success,
    ).toBe(false);
  });

  it("names the app and its access on every observe and act, never a bare bundle id", () => {
    expect(
      ComputerUseSessionObserveParamsSchema.parse({
        app: target,
        includeScreenshot: true,
        window: "window-1",
        sessionId,
      }),
    ).toEqual({
      app: target,
      includeScreenshot: true,
      window: "window-1",
      sessionId,
    });
    expect(
      ComputerUseSessionObserveParamsSchema.safeParse({ app: identity.bundleId, sessionId })
        .success,
    ).toBe(false);
    expect(
      ComputerUseSessionObserveParamsSchema.safeParse({ app: { identity }, sessionId }).success,
    ).toBe(false);
    expect(
      ComputerUseSessionActParamsSchema.safeParse({
        actions: [{ keys: "cmd+s", type: "key" }],
        app: identity.bundleId,
        window: "window-1",
        snapshot: "obs-1",
        sessionId,
      }).success,
    ).toBe(false);
  });

  it("carries one deadline on any helper or bridge request, inside its bound", () => {
    const request = { id: 1, method: "permissions.get", params: {} };
    expect(ComputerUseHelperEnvelopeSchema.safeParse(request).success).toBe(true);
    for (const timeoutMs of [1, computerUseMaxTimeoutMs]) {
      expect(ComputerUseHelperEnvelopeSchema.safeParse({ ...request, timeoutMs }).success).toBe(
        true,
      );
      expect(
        ComputerUseBridgeFrameSchema.safeParse({
          id: 1,
          kind: "request",
          method: "apps.installed",
          params: {},
          timeoutMs,
        }).success,
      ).toBe(true);
    }
    for (const timeoutMs of [0, -1, 1.5, computerUseMaxTimeoutMs + 1]) {
      expect(ComputerUseHelperEnvelopeSchema.safeParse({ ...request, timeoutMs }).success).toBe(
        false,
      );
      expect(
        ComputerUseBridgeFrameSchema.safeParse({
          id: 1,
          kind: "request",
          method: "apps.installed",
          params: {},
          timeoutMs,
        }).success,
      ).toBe(false);
    }
  });

  it("lets typing name its target, and still types into the focus without one", () => {
    expect(ComputerUseActionSchema.parse({ text: "Agenda", type: "type" })).toEqual({
      text: "Agenda",
      type: "type",
    });
    expect(
      ComputerUseActionSchema.parse({ target: { x: 10, y: 20 }, text: "Agenda", type: "type" }),
    ).toEqual({ target: { x: 10, y: 20 }, text: "Agenda", type: "type" });
    expect(
      ComputerUseActionSchema.safeParse({ target: { index: -1 }, text: "Agenda", type: "type" })
        .success,
    ).toBe(false);
  });

  it("bounds a screenshot by its long side and by its pixels", () => {
    const screenshot = { base64: "AAAA", height: 798, mime: "image/jpeg", width: 1_440 } as const;
    expect(screenshot.width * screenshot.height).toBeLessThanOrEqual(
      computerUseScreenshotMaxPixels,
    );
    expect(ComputerUseScreenshotSchema.safeParse(screenshot).success).toBe(true);
    expect(
      ComputerUseScreenshotSchema.safeParse({
        ...screenshot,
        width: computerUseScreenshotMaxLongSide + 1,
      }).success,
    ).toBe(false);
    // Both sides inside the long-side bound, and the picture still too big.
    expect(
      ComputerUseScreenshotSchema.safeParse({ ...screenshot, height: 1_000, width: 1_200 }).success,
    ).toBe(false);
    expect(computerUseTreeMaxBytes).toBe(32_000);
  });
});

describe("computer use discovery and approval push", () => {
  it("carries paginated app identities and optional icons without exposing paths", () => {
    expect(ComputerUseInstalledAppsParamsSchema.parse({})).toEqual({
      query: "",
      limit: 50,
      offset: 0,
      icons: false,
    });
    const result = { apps: [{ identity, running: true }], total: 10 };
    expect(ComputerUseInstalledAppsResultSchema.parse(result)).toEqual(result);
    expect(
      ComputerUseInstalledAppsResultSchema.safeParse({
        apps: [{ identity, running: false, path: "/Applications/Notes.app" }],
        total: 1,
      }).success,
    ).toBe(false);
    expect(ComputerUseInstalledAppsResultSchema.safeParse({ apps: [] }).success).toBe(false);
  });

  it("requires geometry even without a screenshot and rejects the retired event and error", () => {
    expect(
      ComputerUseObservationSchema.safeParse({ ...observation, geometry: undefined }).success,
    ).toBe(false);
    expect(ComputerUseErrorCodeSchema.safeParse("user-intervened").success).toBe(false);
    expect(
      ComputerUseBridgeFrameSchema.safeParse({
        event: "session.intervened",
        kind: "event",
        params: { app: identity.bundleId, sessionId },
      }).success,
    ).toBe(false);
  });
});

describe("window-addressed computer use", () => {
  const window = {
    ref: "window-1",
    windowId: "win_00000000-0000-4000-8000-000000000042",
    title: "Notes",
    focused: true,
    main: true,
    minimized: false,
    onScreen: true,
    modal: false,
    current: true,
    frame: { x: 0, y: 0, width: 900, height: 600 },
  };
  it("refuses malformed window identities, oversized inventories and leaked owner refs", () => {
    for (const patch of [
      { ref: "" },
      { ref: "x".repeat(129) },
      { id: -1 },
      { id: 1.5 },
      { title: "x".repeat(1025) },
      { current: undefined },
      { extra: true },
    ])
      expect(WindowInfoSchema.safeParse({ ...window, ...patch }).success).toBe(false);
    const owner = {
      windowId: window.windowId,
      title: window.title,
      minimized: window.minimized,
      onScreen: window.onScreen,
    };
    expect(OwnerWindowInfoSchema.parse(owner)).toEqual(owner);
    expect(OwnerWindowInfoSchema.safeParse({ ...owner, ref: window.ref }).success).toBe(false);
    expect(
      computerUseHelperResults["session.windows"].safeParse({
        windows: Array(65).fill(window),
      }).success,
    ).toBe(false);
    expect(
      ComputerUseObservationSchema.safeParse({
        ...observation,
        blockedBy: Array(9).fill({ id: 1, title: "Save", kind: "dialog" }),
      }).success,
    ).toBe(false);
    expect(
      ComputerUseObservationSchema.safeParse({ ...observation, observationId: "legacy" }).success,
    ).toBe(false);
    expect(ComputerUseActionSchema.safeParse({ type: "wait", ms: 1 }).success).toBe(false);
  });
  it("claims and binds windows explicitly, including the current-window selector", () => {
    expect(ComputerUseSessionWindowsParamsSchema.parse({ sessionId, app: target })).toEqual({
      sessionId,
      app: target,
    });
    for (const selected of [null, "win_00000000-0000-4000-8000-000000000042"])
      expect(
        ComputerUseSessionBindParamsSchema.parse({ sessionId, app: target, windowId: selected })
          .windowId,
      ).toBe(selected);
    for (const selected of [undefined, -1, 1.5, "window-1"])
      expect(
        ComputerUseSessionBindParamsSchema.safeParse({
          sessionId,
          app: target,
          window: selected,
        }).success,
      ).toBe(false);
    expect(computerUseHelperResults["session.bind"].parse({ window })).toEqual({ window });
    expect(computerUseHelperResults["session.windows"].parse({ windows: [window] })).toEqual({
      windows: [window],
    });
  });
});

describe("owner window compatibility", () => {
  it("requires version 3 for exact-window opens and keeps response readers tolerant", () => {
    expect(macOwnerViewVersion).toBe(3);
    const command = {
      type: "tab.open",
      target: {
        kind: "window",
        computerId: fence.runnerId,
        windowId: "win_00000000-0000-4000-8000-000000000042",
      },
      idempotencyKey: "open-window",
    };
    expect(TabCommandSchema.parse(command)).toEqual(command);
    for (const window of [-1, 1.5, "42"])
      expect(
        TabCommandSchema.safeParse({
          ...command,
          target: { ...command.target, window },
        }).success,
      ).toBe(false);
    const view = {
      connectionId: "connection",
      machineId: fence.runnerId,
      target: { kind: "app", app: identity, windowId: command.target.windowId },
      viewId: "cvw_00000000-0000-4000-8000-000000000001",
      generation: 1,
      state: "ready",
      window: { windowId: command.target.windowId, title: "Notes", future: true },
      openedAt: "2026-10-26T00:00:00.000Z",
      expiresAt: "2026-10-26T00:10:00.000Z",
      unavailableReason: null,
      future: true,
    };
    expect(ComputerViewSchema.parse(view).window).toEqual({
      windowId: command.target.windowId,
      title: "Notes",
    });
    expect(ComputerViewSchema.parse({ ...view, window: null }).window).toBeNull();
    expect(
      runnerSupportsComputerUse({ platform: "darwin", protocolVersion: 6, computerUseVersion: 2 }),
    ).toBe(true);
    for (const module of [
      undefined,
      { platform: "darwin" as const, protocolVersion: 5, computerUseVersion: 2 as const },
      { platform: "android" as const, protocolVersion: 4, computerUseVersion: 2 as const },
    ])
      expect(runnerSupportsComputerUse(module)).toBe(false);
  });
});

it.each([undefined, 1, 2])(
  "reads video profile %s tolerantly without a protocol bump",
  (videoProfile) => {
    const profile = videoProfile === undefined ? {} : { videoProfile };
    const permissions = { accessibility: "granted", screenRecording: "granted" };
    expect(
      ComputerUseHelloParamsSchema.parse({ clientVersion: "test", protocolVersion: 10, ...profile })
        .videoProfile,
    ).toBe(videoProfile === 1 ? 1 : undefined);
    expect(
      ComputerUseHelloResultSchema.parse({
        helperVersion: "test",
        minProtocolVersion: 10,
        protocolVersion: 10,
        permissions,
        ...profile,
      }).videoProfile,
    ).toBe(videoProfile === 1 ? 1 : undefined);
    expect(ComputerUsePermissionsResultSchema.parse({ permissions, ...profile }).videoProfile).toBe(
      videoProfile === 1 ? 1 : undefined,
    );
  },
);

it("bounds helper video fps and bitrate while preserving the legacy shape", () => {
  const streamId = "dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const start = {
    streamId,
    target: { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    sources: [],
    maxLongSide: 1280,
    maxFps: 30,
  };
  expect(macWindowVideoParams["display.start"].parse(start)).toEqual(start);
  for (const maxFps of [0, 1, 30, 60, 61])
    expect(macWindowVideoParams["display.start"].safeParse({ ...start, maxFps }).success).toBe(
      maxFps >= 1 && maxFps <= 60,
    );
  for (const maxBitrate of [null, 149_999, 150_000, 20_000_000, 20_000_001]) {
    const valid = maxBitrate === null || (maxBitrate >= 150_000 && maxBitrate <= 20_000_000);
    expect(macWindowVideoParams["display.start"].safeParse({ ...start, maxBitrate }).success).toBe(
      valid,
    );
    expect(
      macWindowVideoParams["display.demand"].safeParse({
        streamId,
        revision: 1,
        sources: [],
        maxBitrate,
      }).success,
    ).toBe(valid);
  }
});

it("ignores unknown Passwords authority versions without discarding the receiver", () => {
  for (const authority of [1, 3, 99]) {
    expect(
      computerUseBridgePasswordsResults["passwords.capabilities"].parse({
        authority,
        receiver: null,
      }),
    ).toEqual({ authority: null, receiver: null });
  }
  expect(
    computerUseBridgePasswordsResults["passwords.capabilities"].parse({
      authority: 2,
      receiver: null,
    }).authority,
  ).toBe(2);
});
