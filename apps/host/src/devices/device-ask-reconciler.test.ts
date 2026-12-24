import {
  classifyHomeAuthFailure,
  createId,
  DeviceIdSchema,
  harnessUsageLimitFailureCode,
  type RunnerId,
} from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceAskReconciler } from "./device-ask-reconciler.js";

type ReconcilerOptions = ConstructorParameters<typeof DeviceAskReconciler>[0];

describe("DeviceAskReconciler", () => {
  it("reads a phone as online while its screen serves its apps, its app away", async () => {
    const deviceId = DeviceIdSchema.parse(createId("device"));
    const app = createId("runner");
    const helper = createId("runner");
    const mac = createId("runner");
    const online = async (platform: "android" | "ios", connected: readonly RunnerId[]) => {
      const database = {
        selectFrom: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          where: vi.fn().mockReturnThis(),
          executeTakeFirst: vi.fn().mockResolvedValue({
            id: deviceId,
            platform,
            accessPolicy: { reach: "nobody", apps: true },
            facts: null,
            removedAt: null,
          }),
          execute: vi.fn().mockResolvedValue([]),
        })),
      } as unknown as ConstructorParameters<typeof DeviceAskReconciler>[0]["database"];
      const reconciler = new DeviceAskReconciler({
        database,
        store: {
          getRunnerHomeDeviceId: vi.fn(async () => deviceId),
          // Its app speaks for the phone.
          getDeviceLegacyRunnerId: vi.fn(async () => app),
          listDeviceDrivers: vi.fn(async () => [
            { deviceId, role: "screen" as const, runnerId: platform === "ios" ? mac : helper },
            { deviceId, role: "self" as const, runnerId: app },
          ]) as never,
          requests: {
            settleDeviceNeedsForDevice: vi.fn(async () => ({ requests: [] })),
          },
        },
        runners: {
          isRunnerConnected: vi.fn((id: RunnerId) => connected.includes(id)),
          isRunnerAsleep: vi.fn(() => false),
          lookAtDevices: vi.fn(),
        },
        onSettled: vi.fn(),
        onError: vi.fn(),
      });
      return (await reconciler.evaluateState(deviceId))!.state.online;
    };
    expect(await online("android", [app])).toBe(true);
    // An Android phone's helper serves its apps itself.
    expect(await online("android", [helper])).toBe(true);
    expect(await online("android", [])).toBe(false);
    // A Mac connected says nothing of the iPhone it may be relaying.
    expect(await online("ios", [mac])).toBe(false);
  });

  describe("looking at a device again", () => {
    const deviceId = DeviceIdSchema.parse(createId("runner"));
    const runnerId = deviceId as unknown as RunnerId;
    const minute = 60_000;

    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    /** One Mac, and when the Requests waiting on its permissions were opened. */
    function mac() {
      const waiting: Date[] = [];
      const read = vi.fn(async () =>
        waiting.length > 0
          ? [{ deviceId, askedAt: new Date(Math.max(...waiting.map((at) => at.getTime()))) }]
          : [],
      );
      const query: object = new Proxy(
        {},
        {
          get: (_, name) =>
            name === "execute"
              ? read
              : name === "executeTakeFirst"
                ? async () => undefined
                : () => query,
        },
      );
      const look = vi.fn();
      const onError = vi.fn();
      const reconciler = new DeviceAskReconciler({
        database: { selectFrom: () => query } as unknown as ReconcilerOptions["database"],
        store: {
          getRunnerHomeDeviceId: async () => deviceId,
          getDeviceLegacyRunnerId: async () => runnerId,
          listDeviceDrivers: async () => [],
          requests: { settleDeviceNeedsForDevice: async () => ({ requests: [] }) },
        },
        runners: {
          isRunnerConnected: () => true,
          isRunnerAsleep: () => false,
          lookAtDevices: look,
        },
        onSettled: () => {},
        onError,
      });
      const ask = () => {
        waiting.push(new Date());
        reconciler.watch();
      };
      /** How often it looks in this time from now. */
      const looks = async (ms: number) => {
        const before = look.mock.calls.length;
        await vi.advanceTimersByTimeAsync(ms);
        return look.mock.calls.length - before;
      };
      return { waiting, read, look, onError, reconciler, ask, looks };
    }

    it("looks at once, every 5 seconds while the person is likely at it, then once a minute", async () => {
      const { ask, look, looks } = mac();
      ask();
      expect(await looks(0)).toBe(1);
      expect(look).toHaveBeenCalledWith(runnerId);
      expect(await looks(minute)).toBe(12);
      await looks(9 * minute);
      expect(await looks(10 * minute)).toBe(10);
      // Something new was asked there: the person is at it again.
      ask();
      expect(await looks(0)).toBe(1);
      expect(await looks(minute)).toBe(12);
    });

    it("looks at nothing until a Request waits on a permission, and stops with the last one", async () => {
      const { ask, looks, read, reconciler, waiting } = mac();
      reconciler.watch();
      expect(await looks(10 * minute)).toBe(0);
      expect(read).toHaveBeenCalledOnce();
      ask();
      expect(await looks(20_000)).toBe(5);
      waiting.length = 0;
      expect(await looks(10 * minute)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("looks no more often for a second Request than for one", async () => {
      const { ask, looks } = mac();
      ask();
      ask();
      await looks(0);
      expect(await looks(minute)).toBe(12);
    });

    it("stops when the Home closes, also while it is reading", async () => {
      const { ask, looks, read, reconciler } = mac();
      ask();
      await looks(0);
      const reading = Promise.withResolvers<never[]>();
      read.mockImplementationOnce(() => reading.promise);
      await looks(5_000);
      reconciler.close();
      reading.resolve([]);
      expect(await looks(10 * minute)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps looking after a read that failed", async () => {
      const { ask, looks, onError, read } = mac();
      ask();
      await looks(0);
      const lost = new Error("Connection terminated");
      read.mockRejectedValueOnce(lost);
      expect(await looks(5_000)).toBe(0);
      expect(onError).toHaveBeenCalledExactlyOnceWith(lost);
      expect(await looks(5_000)).toBe(1);
    });
  });
});

describe("classifyHomeAuthFailure", () => {
  it("matches real sign-out failures across AI engine drivers and excludes usage limits", () => {
    expect(classifyHomeAuthFailure(harnessUsageLimitFailureCode, "Rate limit reached")).toBeNull();
    // Claude driver
    expect(
      classifyHomeAuthFailure("harness_error", "OAuth token revoked. Sign in to Claude again."),
    ).toBe("signed-out");
    expect(classifyHomeAuthFailure("harness_error", "Invalid API key · Fix external API key")).toBe(
      "signed-out",
    );
    // Antigravity driver
    expect(
      classifyHomeAuthFailure("harness_error", "Antigravity requires Google authentication"),
    ).toBe("signed-out");
    // Grok / Muse drivers
    expect(classifyHomeAuthFailure("unauthorized", "Request failed")).toBe("signed-out");
    expect(classifyHomeAuthFailure("harness_error", "Account is not logged in")).toBe("signed-out");
    expect(classifyHomeAuthFailure("harness_error", "User is not authenticated")).toBe(
      "signed-out",
    );
    // Cursor / Codex drivers
    expect(
      classifyHomeAuthFailure("harness_error", "Sign in to use Cursor. Run `agent login`."),
    ).toBe("signed-out");
    expect(
      classifyHomeAuthFailure("harness_error", "Warning: The provided API key is invalid."),
    ).toBe("signed-out");
    expect(classifyHomeAuthFailure("harness_error", "Sign in to Codex on this Runner")).toBe(
      "signed-out",
    );
    // OpenCode / Pi drivers
    expect(
      classifyHomeAuthFailure(
        "harness_error",
        "Unauthorized — sign this OpenCode account in again",
      ),
    ).toBe("signed-out");
    expect(classifyHomeAuthFailure("cursor_authentication", "Authentication required")).toBe(
      "signed-out",
    );
    expect(classifyHomeAuthFailure("harness_error", "OpenRouter rejected the API key")).toBe(
      "signed-out",
    );
    expect(
      classifyHomeAuthFailure("harness_error", "No API key found for the selected model."),
    ).toBe("signed-out");
    expect(
      classifyHomeAuthFailure(
        "harness_error",
        '401 {"type":"error","error":{"type":"authentication_error","message":"API key is invalid."}}',
      ),
    ).toBe("signed-out");
  });

  it("recognizes the two ACP sign-in messages from Runners that lost the refusal code", () => {
    expect(classifyHomeAuthFailure("harness_error", "Sign in to this agent in AI settings.")).toBe(
      "signed-out",
    );
    expect(
      classifyHomeAuthFailure(
        "runner_execution_error",
        "Enter an API key in AI settings before starting this agent.",
      ),
    ).toBe("signed-out");
  });

  it("does not misclassify plugin, website, or ordinary network failures as AI engine sign-out", () => {
    expect(
      classifyHomeAuthFailure("harness_error", "Sign in to this agent on the plugin website."),
    ).toBeNull();
    expect(
      classifyHomeAuthFailure("harness_error", "Enter an API key in the plugin's settings."),
    ).toBeNull();
    expect(classifyHomeAuthFailure("harness_error", "Gmail OAuth token expired")).toBeNull();
    expect(
      classifyHomeAuthFailure("harness_error", "Stripe checkout session expired for user"),
    ).toBeNull();
    expect(
      classifyHomeAuthFailure("harness_error", "Please sign in to GitHub again in the browser."),
    ).toBeNull();
    expect(
      classifyHomeAuthFailure("harness_error", "Google Drive returned 403 forbidden"),
    ).toBeNull();
    expect(
      classifyHomeAuthFailure("harness_error", "Network timeout connecting to remote server"),
    ).toBeNull();
  });
});
