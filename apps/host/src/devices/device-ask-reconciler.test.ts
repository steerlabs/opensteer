import {
  createId,
  desktopAppKey,
  DeviceIdSchema,
  harnessUsageLimitFailureCode,
  isDeviceNeedMet,
  OpensteerError,
  type DeviceId,
  type Request,
  type RunnerId,
} from "@opensteer/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  classifyHomeAuthFailure,
  DeviceAskReconciler,
  inferDeviceNeedsFromError,
} from "./device-ask-reconciler.js";
import { DeviceAccessRefusal, evaluateDeviceNeeds } from "../administration/device-access.js";
import {
  ComputerReplService,
  replFailureContextOf,
} from "../computer-use/computer-repl/computer-repl-service.js";
import { DeviceToolHandlers } from "../mcp/handlers/devices.js";
import type { RunCaller, ProgramCaller } from "../mcp/agent-caller.js";

describe("inferDeviceNeedsFromError", () => {
  const deviceId = DeviceIdSchema.parse(createId("runner"));

  it("reads a driver's remedy code and never turns a Windows or Linux refusal into a Mac grant", () => {
    // A Windows "Accessibility" sentence is not a Mac System Settings pane.
    expect(
      inferDeviceNeedsFromError({
        code: "permission-required",
        message: "Opensteer needs Accessibility to operate this app.",
        machineId: deviceId,
        deviceName: "Work PC",
        platform: "windows",
      }),
    ).toBeNull();
    expect(
      inferDeviceNeedsFromError({
        code: "permission-required",
        message: "The screen-capture portal was declined.",
        machineId: deviceId,
        deviceName: "Laptop",
        platform: "linux",
        remedyCode: "linux-portal-screencast",
      }),
    ).toBeNull();
    expect(
      inferDeviceNeedsFromError({
        code: "permission-required",
        message: "That window runs as administrator.",
        machineId: deviceId,
        deviceName: "Work PC",
        platform: "windows",
        remedyCode: "windows-elevated-target",
      }),
    ).toBeNull();
    // A Mac's code wins over its sentence.
    expect(
      inferDeviceNeedsFromError({
        code: "permission-required",
        message: "Opensteer needs Accessibility.",
        machineId: deviceId,
        deviceName: "MacBook Pro",
        platform: "macos",
        remedyCode: "macos-screen-recording",
      }),
    ).toMatchObject({
      title: "Allow Screen Recording on MacBook Pro",
      needs: [{ kind: "os-permission", permission: "screen-recording" }],
    });
  });

  it("maps sleeping Mac, switch off, live OS permission states, and update errors", () => {
    expect(
      inferDeviceNeedsFromError({
        code: "device-asleep",
        message: "This device is asleep.",
        machineId: deviceId,
        deviceName: "MacBook Pro",
      }),
    ).toMatchObject({
      deviceId,
      title: "Waiting for MacBook Pro",
      needs: [{ kind: "awake", deviceId, settledOn: "device" }],
    });

    expect(
      inferDeviceNeedsFromError({
        code: "device-access-off",
        message: "Apps access is off.",
        machineId: deviceId,
        deviceName: "MacBook Pro",
        capability: "apps",
      }),
    ).toMatchObject({
      deviceId,
      title: "Turn on Apps on MacBook Pro",
      needs: [{ kind: "switch", capability: "apps", settledOn: "any-client" }],
    });

    expect(
      inferDeviceNeedsFromError({
        code: "permission-required",
        message: "Opensteer needs Screen Recording and must restart to apply.",
        machineId: deviceId,
        deviceName: "MacBook Pro",
      }),
    ).toMatchObject({
      deviceId,
      title: "Allow Screen Recording on MacBook Pro",
      needs: [
        {
          kind: "os-permission",
          permission: "screen-recording",
          state: "needs_restart",
          settledOn: "device",
        },
      ],
      externalAction: { kind: "restart-app", label: "Restart Opensteer" },
    });

    expect(
      inferDeviceNeedsFromError({
        code: "permission-required",
        message: "Enable Opensteer accessibility service in phone settings.",
        machineId: deviceId,
        deviceName: "Pixel 9",
        platform: "android",
      }),
    ).toMatchObject({
      needs: [{ kind: "os-permission", permission: "android-accessibility", state: "denied" }],
    });
  });
});

describe("evaluateDeviceNeeds", () => {
  const deviceId = DeviceIdSchema.parse(createId("runner"));
  const fakeDb = {} as Parameters<typeof evaluateDeviceNeeds>[0];

  it("collects all unmet Home-owned and live device needs together", async () => {
    const result = await evaluateDeviceNeeds(fakeDb, {
      deviceId,
      capability: "apps",
      online: false,
      asleep: true,
      known: {
        name: "Studio Mac",
        removed: false,
        accessPolicy: { reach: "owner", browser: true, apps: false, files: false },
      },
      app: {
        approved: false,
        appName: "Numbers",
        bundleId: "com.apple.iWork.Numbers",
        definitionId: "macos-app",
      },
      liveOsPermission: { permission: "accessibility", state: "denied" },
    });
    expect(result).toMatchObject({
      kind: "ask",
      deviceId,
      deviceName: "Studio Mac",
      needs: [
        { kind: "awake", deviceId, settledOn: "device" },
        { kind: "switch", capability: "apps", settledOn: "any-client" },
        { kind: "app-approval", appName: "Numbers", settledOn: "device" },
        { kind: "os-permission", permission: "accessibility", state: "denied" },
      ],
    });
  });

  it("returns not_found for removed devices and refused when stopped", async () => {
    await expect(
      evaluateDeviceNeeds(fakeDb, {
        deviceId,
        capability: "apps",
        online: true,
        known: { name: "Old Mac", removed: true, accessPolicy: {} },
      }),
    ).resolves.toEqual({ kind: "not_found" });

    const stopped = await evaluateDeviceNeeds(fakeDb, {
      deviceId,
      capability: "apps",
      online: true,
      stopped: true,
      known: { name: "Studio Mac", removed: false, accessPolicy: { apps: true } },
    });
    expect(stopped.kind).toBe("refused");
  });
});

describe("DeviceAskReconciler", () => {
  it("meets a Windows or Linux app's ask by its app key, and a Mac app's by its bundle id", async () => {
    const deviceId = DeviceIdSchema.parse(createId("runner"));
    const runnerId = deviceId as unknown as RunnerId;
    const notepad = {
      platform: "windows" as const,
      kind: "desktop" as const,
      appUserModelId: null,
      packageFamily: null,
      executableIdentity: "c:\\windows\\system32\\notepad.exe",
      publisherIdentity: "CN=Microsoft Windows",
      displayName: "Notepad",
    };
    const gedit = {
      platform: "linux" as const,
      desktopId: "org.gnome.gedit.desktop",
      packageIdentity: null,
      executableIdentity: "/usr/bin/gedit",
      displayName: "Text Editor",
    };
    const executeTakeFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: deviceId,
        accessPolicy: { reach: "owner", browser: true, apps: true, files: true },
        facts: null,
        removedAt: null,
      })
      .mockResolvedValueOnce({ appApproval: "ask" });
    const database = {
      selectFrom: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        executeTakeFirst,
        // Stored keys: a Windows app's opaque key, and a Mac app's lowercased bundle id.
        execute: vi.fn().mockResolvedValue([
          { computerAppKey: desktopAppKey(notepad), integrationDefinitionId: "macos-app" },
          { computerAppKey: "com.apple.iwork.numbers", integrationDefinitionId: "macos-app" },
        ]),
      })),
    } as unknown as ConstructorParameters<typeof DeviceAskReconciler>[0]["database"];
    const reconciler = new DeviceAskReconciler({
      database,
      store: {
        getRunnerHomeDeviceId: vi.fn(async () => deviceId),
        getDeviceLegacyRunnerId: vi.fn(async () => runnerId),
        listDeviceDrivers: vi.fn(async () => []),
        requests: {
          settleDeviceNeedsForDevice: vi.fn(async () => ({ requests: [] })),
          listPendingDeviceAsksForDevice: vi.fn(async () => []),
        },
      },
      runners: {
        isRunnerConnected: vi.fn(() => true),
        isRunnerAsleep: vi.fn(() => false),
        sendDeviceAsk: vi.fn(() => true),
        clearDeviceAsk: vi.fn(() => true),
      },
      homeName: async () => "My Cloud Computer",
      onSettled: vi.fn(),
    });
    const evaluated = await reconciler.evaluateState(deviceId);
    expect(evaluated).not.toBeNull();
    const ask = (appName: string, key: { bundleId?: string; appKey?: string }) =>
      ({
        kind: "app-approval",
        deviceId,
        deviceName: "Computer",
        appName,
        bundleId: key.bundleId ?? null,
        ...(key.appKey ? { appKey: key.appKey } : {}),
        definitionId: "macos-app",
        settledOn: "device",
      }) as const;
    const state = evaluated!.state;
    expect(isDeviceNeedMet(ask("Notepad", { appKey: desktopAppKey(notepad) }), state)).toBe(true);
    expect(isDeviceNeedMet(ask("Text Editor", { appKey: desktopAppKey(gedit) }), state)).toBe(
      false,
    );
    // A Mac app is met exactly as before.
    expect(isDeviceNeedMet(ask("Numbers", { bundleId: "com.apple.iWork.Numbers" }), state)).toBe(
      true,
    );
  });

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
            listPendingDeviceAsksForDevice: vi.fn(async () => []),
          },
        },
        runners: {
          isRunnerConnected: vi.fn((id: RunnerId) => connected.includes(id)),
          isRunnerAsleep: vi.fn(() => false),
          sendDeviceAsk: vi.fn(() => true),
          clearDeviceAsk: vi.fn(() => true),
        },
        homeName: async () => "Home",
        onSettled: vi.fn(),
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

  it("settles satisfied asks and replays remaining on-device asks on reconnect/wake", async () => {
    const deviceId = DeviceIdSchema.parse(createId("runner"));
    const runnerId = deviceId as unknown as RunnerId;
    const settledId = createId("request");
    const pendingId = createId("request");
    const settledRequest = { id: settledId } as Request;
    // An ask in a task: the panel names the task that asks.
    const stillPendingRequest = {
      id: pendingId,
      kind: "person.question",
      mode: "durable",
      originatingThreadId: createId("thread"),
      payload: { kind: "person.question" },
      presentation: {
        kind: "external",
        subject: { kind: "device.needs", id: deviceId },
        title: "Allow Accessibility on Studio Mac",
        detail: "Needed to open Numbers",
      },
      settlement: {
        mode: "device-report",
        subjectKind: "device-needs",
        deviceId,
        deviceName: "Studio Mac",
        needs: [
          {
            kind: "os-permission",
            deviceId,
            deviceName: "Studio Mac",
            permission: "accessibility",
            state: "denied",
            settledOn: "device",
          },
        ],
      },
    } as unknown as Request;

    const executeTakeFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: deviceId,
        accessPolicy: { reach: "owner", browser: true, apps: true, files: true },
        facts: { permissions: { accessibility: "denied" } },
        removedAt: null,
      })
      .mockResolvedValueOnce({ appApproval: "ask" })
      .mockResolvedValueOnce({ originConnectionId: null });
    const database = {
      selectFrom: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        executeTakeFirst,
        execute: vi.fn().mockResolvedValue([]),
      })),
    } as unknown as ConstructorParameters<typeof DeviceAskReconciler>[0]["database"];

    const sendDeviceAsk = vi.fn(() => true);
    const clearDeviceAsk = vi.fn(() => true);
    const onSettled = vi.fn();

    const reconciler = new DeviceAskReconciler({
      database,
      store: {
        getRunnerHomeDeviceId: vi.fn(async () => deviceId),
        getDeviceLegacyRunnerId: vi.fn(async () => runnerId),
        listDeviceDrivers: vi.fn(async () => []),
        requests: {
          settleDeviceNeedsForDevice: vi.fn(async () => ({ requests: [settledRequest] })),
          listPendingDeviceAsksForDevice: vi.fn(async () => [stillPendingRequest]),
        },
      },
      runners: {
        isRunnerConnected: vi.fn(() => true),
        isRunnerAsleep: vi.fn(() => false),
        sendDeviceAsk,
        clearDeviceAsk,
      },
      homeName: async () => "My Cloud Computer",
      onSettled,
    });

    await reconciler.onRunnerRegistered(runnerId);

    // Settled ask that was never pushed does NOT emit a redundant no-op clearDeviceAsk frame;
    // still-pending owner ask IS pushed on reconnect.
    expect(clearDeviceAsk).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(sendDeviceAsk).toHaveBeenCalledWith(
      runnerId,
      expect.objectContaining({
        requestId: pendingId,
        homeName: "My Cloud Computer",
        title: "Allow Accessibility on Studio Mac",
      }),
    );

    // Clearing a previously pushed ask DOES emit clearDeviceAsk.
    await reconciler.clearDeviceAsk(deviceId, pendingId);
    expect(clearDeviceAsk).toHaveBeenCalledWith(runnerId, pendingId);
  });

  it("only pushes actionable on-device panel needs (skips switch-only and awake-only asks)", async () => {
    const deviceId = DeviceIdSchema.parse(createId("runner"));
    const runnerId = deviceId as unknown as RunnerId;
    const sendDeviceAsk = vi.fn(() => true);
    const database = {
      selectFrom: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        executeTakeFirst: vi
          .fn()
          .mockResolvedValue({ originConnectionId: null, connectionId: null }),
        execute: vi.fn().mockResolvedValue([]),
      })),
    } as unknown as ConstructorParameters<typeof DeviceAskReconciler>[0]["database"];
    const reconciler = new DeviceAskReconciler({
      database,
      store: {
        getRunnerHomeDeviceId: vi.fn(async () => deviceId),
        getDeviceLegacyRunnerId: vi.fn(async () => runnerId),
        listDeviceDrivers: vi.fn(async () => []),
        requests: {
          settleDeviceNeedsForDevice: vi.fn(async () => ({ requests: [] })),
          listPendingDeviceAsksForDevice: vi.fn(async () => []),
        },
      },
      runners: {
        isRunnerConnected: vi.fn(() => true),
        isRunnerAsleep: vi.fn(() => false),
        sendDeviceAsk,
        clearDeviceAsk: vi.fn(() => true),
      },
      homeName: async () => "My Cloud Computer",
      onSettled: vi.fn(),
    });

    const baseRequest = (needs: readonly unknown[]) =>
      ({
        id: createId("request"),
        kind: "person.question",
        mode: "durable",
        originatingThreadId: createId("thread"),
        payload: { kind: "person.question" },
        presentation: {
          kind: "external",
          subject: { kind: "device.needs", id: deviceId },
          title: "Needs action",
        },
        settlement: {
          mode: "device-report",
          subjectKind: "device-needs",
          deviceId,
          deviceName: "Studio Mac",
          needs,
        },
      }) as unknown as Request;

    // Switch-only ask: lives in Opensteer Needs you, not on the Mac floating panel.
    await reconciler.pushDeviceAsk(
      deviceId,
      baseRequest([
        {
          kind: "switch",
          deviceId,
          deviceName: "Studio Mac",
          capability: "apps",
          settledOn: "any-client",
        },
      ]),
    );
    // Awake-only ask: Mac is asleep when created and settled on wake before panel shows.
    await reconciler.pushDeviceAsk(
      deviceId,
      baseRequest([{ kind: "awake", deviceId, deviceName: "Studio Mac", settledOn: "device" }]),
    );
    expect(sendDeviceAsk).not.toHaveBeenCalled();

    // Mixed ask pushes ONLY the actionable on-device permission need.
    await reconciler.pushDeviceAsk(
      deviceId,
      baseRequest([
        {
          kind: "switch",
          deviceId,
          deviceName: "Studio Mac",
          capability: "apps",
          settledOn: "any-client",
        },
        {
          kind: "os-permission",
          deviceId,
          deviceName: "Studio Mac",
          permission: "accessibility",
          state: "denied",
          settledOn: "device",
        },
      ]),
    );
    expect(sendDeviceAsk).toHaveBeenCalledTimes(1);
    expect(sendDeviceAsk).toHaveBeenCalledWith(
      runnerId,
      expect.objectContaining({
        needs: [expect.objectContaining({ kind: "os-permission", permission: "accessibility" })],
      }),
    );
  });

  it("never pushes connected-agent or connection-lineage asks over host.device.ask in pushDeviceAsk or onRunnerRegistered (Rule 3)", async () => {
    const deviceId = DeviceIdSchema.parse(createId("runner"));
    const runnerId = deviceId as unknown as RunnerId;
    const lineageThreadId = createId("thread");
    const ownerThreadId = createId("thread");
    const lineageRunId = createId("run");
    const sendDeviceAsk = vi.fn(() => true);

    const makeAsk = (overrides: Record<string, unknown>) =>
      ({
        id: createId("request"),
        kind: "person.question",
        mode: "durable",
        originatingThreadId: ownerThreadId,
        originatingRunId: null,
        originatingOccurrenceId: null,
        originatingWatchActivationId: null,
        originatingConnectionId: null,
        payload: { kind: "person.question" },
        presentation: {
          kind: "external",
          subject: { kind: "device.needs", id: deviceId },
          title: "Allow Accessibility on Studio Mac",
          detail: "Agent-authored detail that must never leak out",
        },
        settlement: {
          mode: "device-report",
          subjectKind: "device-needs",
          deviceId,
          deviceName: "Studio Mac",
          needs: [
            {
              kind: "os-permission",
              deviceId,
              deviceName: "Studio Mac",
              permission: "accessibility",
              state: "denied",
              settledOn: "device",
            },
          ],
        },
        ...overrides,
      }) as unknown as Request;

    const lineageThreadAsk = makeAsk({ originatingThreadId: lineageThreadId });
    const lineageRunAsk = makeAsk({
      originatingThreadId: ownerThreadId,
      originatingRunId: lineageRunId,
    });
    // A connected agent's own ask: no task holds it.
    const directAgentAsk = makeAsk({
      originatingThreadId: null,
      originatingConnectionId: createId("agentConnection"),
    });

    const database = {
      selectFrom: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        where: vi.fn(function (this: { _id?: string }, _col: string, _op: string, val: unknown) {
          this._id = String(val);
          return this;
        }),
        executeTakeFirst: vi.fn(async function (this: { _id?: string }) {
          if (table === "devices") {
            return {
              id: deviceId,
              accessPolicy: { reach: "owner", browser: true, apps: true, files: true },
              facts: { permissions: { accessibility: "denied" } },
              removedAt: null,
            };
          }
          if (table === "computerUsePolicies") return { appApproval: "ask" };
          if (table === "threads") {
            return { originConnectionId: this._id === lineageThreadId ? "mcn_agent" : null };
          }
          if (table === "runs") {
            return { connectionId: this._id === lineageRunId ? "mcn_agent" : null };
          }
          return undefined;
        }),
        execute: vi.fn().mockResolvedValue([]),
      })),
    } as unknown as ConstructorParameters<typeof DeviceAskReconciler>[0]["database"];

    const reconciler = new DeviceAskReconciler({
      database,
      store: {
        getRunnerHomeDeviceId: vi.fn(async () => deviceId),
        getDeviceLegacyRunnerId: vi.fn(async () => runnerId),
        listDeviceDrivers: vi.fn(async () => []),
        requests: {
          settleDeviceNeedsForDevice: vi.fn(async () => ({ requests: [] })),
          listPendingDeviceAsksForDevice: vi.fn(async () => [
            lineageThreadAsk,
            lineageRunAsk,
            directAgentAsk,
          ]),
        },
      },
      runners: {
        isRunnerConnected: vi.fn(() => true),
        isRunnerAsleep: vi.fn(() => false),
        sendDeviceAsk,
        clearDeviceAsk: vi.fn(() => true),
      },
      homeName: async () => "My Cloud Computer",
      onSettled: vi.fn(),
    });

    await reconciler.pushDeviceAsk(deviceId, lineageThreadAsk);
    await reconciler.pushDeviceAsk(deviceId, lineageRunAsk);
    await reconciler.pushDeviceAsk(deviceId, directAgentAsk);
    await reconciler.onRunnerRegistered(runnerId);

    expect(sendDeviceAsk).not.toHaveBeenCalled();
  });
});

describe("classifyHomeAuthFailure", () => {
  it("matches real auth and usage-limit failures across all AI engine drivers", () => {
    expect(classifyHomeAuthFailure(harnessUsageLimitFailureCode, "Rate limit reached")).toBe(
      "usage-limit",
    );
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

describe("DeviceToolHandlers computer_use (The Call Asks)", () => {
  const deviceId = DeviceIdSchema.parse(createId("runner")) as DeviceId;
  const userId = createId("user");
  const threadId = createId("thread");
  const runId = createId("run");
  let repl: ComputerReplService;
  let replRunSeq = 0;

  beforeAll(async () => {
    repl = new ComputerReplService({ invoke: async () => ({ value: [] }) });
    await repl.execute({ runId: "warmup", generation: 1 }, "return 1");
    await repl.endRun("warmup");
  });

  afterAll(async () => {
    await repl.close();
  });

  it("opens one unified ask, pushes to the device, holds, and retries in-place when real REPL proves no prior effect", async () => {
    const requestId = createId("request");
    let attempt = 0;
    const runComputerCode = vi.fn(async (_caller: unknown, code: string) => {
      attempt += 1;
      const context = { runId: `repl-effect-free-${++replRunSeq}`, generation: 1 };
      try {
        return await repl.execute(context, code, undefined, async ({ operation }) => {
          if (operation === "apps") {
            return { value: [{ id: "app_numbers", name: "Numbers", computer: "Studio Mac" }] };
          }
          if (operation === "bind" && attempt === 1) {
            throw new OpensteerError({
              code: "forbidden",
              reason: "permission_required",
              message: "Accessibility is required on Studio Mac.",
              details: {
                machineId: deviceId,
                deviceName: "Studio Mac",
                platform: "macos",
                permission: "accessibility",
                permissionState: "denied",
              },
            });
          }
          if (operation === "bind") {
            return {
              value: {
                window: { ref: "win_1", windowId: "win_1", title: "Q1 Budget" },
                tabId: "tab_1",
              },
            };
          }
          if (operation === "observe") {
            return {
              value: { observation: { snapshot: "Q1 Budget ready" } },
              content: [{ type: "text", text: "Opened Numbers successfully." }],
            };
          }
          return { value: null };
        });
      } finally {
        await repl.endRun(context.runId);
      }
    });

    const createDeviceNeedsRequest = vi.fn(async () => ({
      replayed: false,
      request: { id: requestId, status: "pending" } as Request,
    }));
    const pushDeviceAsk = vi.fn(async () => undefined);
    const holdWait = vi.fn(async () => ({
      record: { requestId, status: "fulfilled" },
      text: "Studio Mac is ready.",
    }));

    const handlers = new DeviceToolHandlers({
      devices: {
        computerToolEnabled: vi.fn(async () => true),
        runComputerCode,
      } as unknown as ConstructorParameters<typeof DeviceToolHandlers>[0]["devices"],
      access: {} as ConstructorParameters<typeof DeviceToolHandlers>[0]["access"],
      store: {
        requests: { createDeviceNeedsRequest },
      } as unknown as NonNullable<ConstructorParameters<typeof DeviceToolHandlers>[0]["store"]>,
      deviceAsks: { pushDeviceAsk },
      requestHold: {
        admit: vi.fn(async () => 0),
        wait: holdWait,
      },
      longRequestHold: async () => true,
    });

    const caller = {
      kind: "run",
      userId,
      claims: { runId, threadId, requestedBy: userId },
    } as unknown as RunCaller;

    const result = await handlers.computer_use({
      caller,
      input: {
        code: 'const w = await (await app("Numbers")).window(); return await w.observe();',
        reason: "Read Q1 budget",
      },
      operationKey: "op_1",
      signal: new AbortController().signal,
    } as Parameters<DeviceToolHandlers["computer_use"]>[0]);

    expect(createDeviceNeedsRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId,
        deviceName: "Studio Mac",
        originatingRunId: runId,
        originatingThreadId: threadId,
        detail: "Read Q1 budget",
        needs: [
          expect.objectContaining({
            kind: "os-permission",
            permission: "accessibility",
            state: "denied",
          }),
        ],
      }),
    );
    expect(pushDeviceAsk).toHaveBeenCalledWith(
      deviceId,
      expect.objectContaining({ id: requestId }),
    );
    expect(holdWait).toHaveBeenCalledTimes(1);
    expect(runComputerCode).toHaveBeenCalledTimes(2);
    expect("isError" in result ? result.isError : undefined).toBeUndefined();
    const combinedText = result.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(combinedText).toContain("Opened Numbers successfully.");
  });

  it("never re-runs a computer_use script when an earlier mutating REPL step ran even if the failing step reports performed: [] (H1)", async () => {
    const requestId = createId("request");
    let clickCount = 0;
    let observedFailureHadEffect: boolean | undefined;
    const runComputerCode = vi.fn(async (_caller: unknown, code: string) => {
      const context = { runId: `repl-post-mutation-${++replRunSeq}`, generation: 1 };
      try {
        const result = await repl.execute(context, code, undefined, async ({ operation }) => {
          if (operation === "apps") {
            return { value: [{ id: "app_mail", name: "Mail", computer: "Studio Mac" }] };
          }
          if (operation === "bind") {
            return {
              value: {
                window: { ref: "win_mail", windowId: "win_mail", title: "Compose" },
                tabId: "tab_mail",
              },
            };
          }
          if (operation === "click") {
            clickCount += 1;
            if (clickCount === 1) return { value: { ok: true } };
            throw new DeviceAccessRefusal("device-asleep", deviceId, "apps", "Studio Mac");
          }
          return { value: null };
        });
        if (result.structuredContent?.error) {
          expect(result.structuredContent.error.performed).toEqual([]);
          observedFailureHadEffect = replFailureContextOf(
            result.structuredContent.error,
          )?.hadEffect;
        }
        return result;
      } finally {
        await repl.endRun(context.runId);
      }
    });
    const createDeviceNeedsRequest = vi.fn(async () => ({
      replayed: false,
      request: { id: requestId, status: "pending" } as Request,
    }));
    const holdWait = vi.fn(async () => ({
      record: { requestId, status: "fulfilled" },
      text: "Studio Mac is awake.",
    }));

    const handlers = new DeviceToolHandlers({
      devices: {
        computerToolEnabled: vi.fn(async () => true),
        runComputerCode,
      } as unknown as ConstructorParameters<typeof DeviceToolHandlers>[0]["devices"],
      access: {} as ConstructorParameters<typeof DeviceToolHandlers>[0]["access"],
      store: {
        requests: { createDeviceNeedsRequest },
      } as unknown as NonNullable<ConstructorParameters<typeof DeviceToolHandlers>[0]["store"]>,
      deviceAsks: { pushDeviceAsk: vi.fn(async () => undefined) },
      requestHold: { admit: vi.fn(async () => 0), wait: holdWait },
      longRequestHold: async () => true,
    });

    const caller = {
      kind: "run",
      userId,
      claims: { runId, threadId, requestedBy: userId },
    } as unknown as RunCaller;

    const result = await handlers.computer_use({
      caller,
      input: {
        code: 'const w = await (await app("Mail")).window(); await w.click(1); await w.click(2);',
      },
      operationKey: "op_repl_mutated",
      signal: new AbortController().signal,
    } as Parameters<DeviceToolHandlers["computer_use"]>[0]);

    expect(observedFailureHadEffect).toBe(true);
    expect(clickCount).toBe(2);
    expect(runComputerCode).toHaveBeenCalledTimes(1);
    expect("isError" in result ? result.isError : undefined).toBeUndefined();
    const combinedText = result.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(combinedText).toContain("did not re-run");
  });

  it("fails closed without auto-retry when REPL failure context is absent", async () => {
    const requestId = createId("request");
    const runComputerCode = vi.fn(async () => ({
      isError: true as const,
      content: [{ type: "text" as const, text: "This device is asleep." }],
      structuredContent: {
        error: {
          code: "device-asleep",
          machineId: deviceId,
          message: "This device is asleep.",
          performed: [],
        },
      },
    }));
    const handlers = new DeviceToolHandlers({
      devices: {
        computerToolEnabled: vi.fn(async () => true),
        runComputerCode,
      } as unknown as ConstructorParameters<typeof DeviceToolHandlers>[0]["devices"],
      access: {} as ConstructorParameters<typeof DeviceToolHandlers>[0]["access"],
      store: {
        requests: {
          createDeviceNeedsRequest: vi.fn(async () => ({
            replayed: false,
            request: { id: requestId, status: "pending" } as Request,
          })),
        },
      } as unknown as NonNullable<ConstructorParameters<typeof DeviceToolHandlers>[0]["store"]>,
      deviceAsks: { pushDeviceAsk: vi.fn(async () => undefined) },
      requestHold: {
        admit: vi.fn(async () => 0),
        wait: vi.fn(async () => ({
          record: { requestId, status: "fulfilled" },
          text: "Studio Mac is awake.",
        })),
      },
      longRequestHold: async () => true,
    });

    const result = await handlers.computer_use({
      caller: {
        kind: "run",
        userId,
        claims: { runId, threadId, requestedBy: userId },
      } as unknown as RunCaller,
      input: { code: 'await app("Mail").window()' },
      operationKey: "op_fail_closed",
      signal: new AbortController().signal,
    } as Parameters<DeviceToolHandlers["computer_use"]>[0]);

    expect(runComputerCode).toHaveBeenCalledTimes(1);
    expect("isError" in result ? result.isError : undefined).toBeUndefined();
    const combinedText = result.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(combinedText).toContain("did not re-run");
  });

  it("returns non-error waiting guidance with held.record.next when hold releases as pending", async () => {
    const requestId = createId("request");
    const runComputerCode = vi.fn(async () => ({
      isError: true as const,
      content: [{ type: "text" as const, text: "This device is asleep." }],
      structuredContent: {
        error: {
          code: "device-asleep",
          machineId: deviceId,
          message: "This device is asleep.",
          performed: [],
        },
      },
    }));
    const handlers = new DeviceToolHandlers({
      devices: {
        computerToolEnabled: vi.fn(async () => true),
        runComputerCode,
      } as unknown as ConstructorParameters<typeof DeviceToolHandlers>[0]["devices"],
      access: {} as ConstructorParameters<typeof DeviceToolHandlers>[0]["access"],
      store: {
        requests: {
          createDeviceNeedsRequest: vi.fn(async () => ({
            replayed: false,
            request: { id: requestId, status: "pending" } as Request,
          })),
        },
      } as unknown as NonNullable<ConstructorParameters<typeof DeviceToolHandlers>[0]["store"]>,
      deviceAsks: { pushDeviceAsk: vi.fn(async () => undefined) },
      requestHold: {
        admit: vi.fn(async () => 0),
        wait: vi.fn(async () => ({
          record: {
            requestId,
            status: "pending",
            next: "The Request is still open. A private steer released this call without answering the Request.",
          },
        })),
      },
      longRequestHold: async () => true,
    });

    const result = await handlers.computer_use({
      caller: {
        kind: "run",
        userId,
        claims: { runId, threadId, requestedBy: userId },
      } as unknown as RunCaller,
      input: { code: 'await app("Mail").window()' },
      operationKey: "op_pending_release",
      signal: new AbortController().signal,
    } as Parameters<DeviceToolHandlers["computer_use"]>[0]);

    expect("isError" in result ? result.isError : undefined).toBeUndefined();
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("A private steer released this call"),
    });
  });

  it("returns pending without holding for automation program callers", async () => {
    const requestId = createId("request");
    const runProgramComputerCode = vi.fn(async () => ({
      isError: true as const,
      content: [{ type: "text" as const, text: "This device is asleep." }],
      structuredContent: {
        error: {
          code: "device-asleep",
          machineId: deviceId,
          message: "This device is asleep.",
          performed: [],
        },
      },
    }));
    const createDeviceNeedsRequest = vi.fn(async () => ({
      replayed: false,
      request: { id: requestId, status: "pending" } as Request,
    }));
    const holdWait = vi.fn();

    const handlers = new DeviceToolHandlers({
      devices: {
        runProgramComputerCode,
      } as unknown as ConstructorParameters<typeof DeviceToolHandlers>[0]["devices"],
      access: {} as ConstructorParameters<typeof DeviceToolHandlers>[0]["access"],
      store: {
        requests: { createDeviceNeedsRequest },
      } as unknown as NonNullable<ConstructorParameters<typeof DeviceToolHandlers>[0]["store"]>,
      deviceAsks: { pushDeviceAsk: vi.fn(async () => undefined) },
      requestHold: { admit: vi.fn(async () => 0), wait: holdWait },
    });

    const caller = {
      kind: "program",
      userId,
      key: "prog_1",
      anchor: { id: threadId },
      program: { kind: "trigger", occurrenceId: "occ_1" },
    } as unknown as ProgramCaller;

    const result = await handlers.computer_use({
      caller,
      input: { code: 'await app("Numbers").observe()' },
      operationKey: "op_2",
      signal: new AbortController().signal,
    } as Parameters<DeviceToolHandlers["computer_use"]>[0]);

    expect(createDeviceNeedsRequest).toHaveBeenCalledTimes(1);
    expect(holdWait).not.toHaveBeenCalled();
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining(requestId),
    });
  });

  it("never re-runs a computer_use script when earlier actions already performed (H1)", async () => {
    const requestId = createId("request");
    const runComputerCode = vi.fn(async () => ({
      isError: true as const,
      content: [{ type: "text" as const, text: "This device is asleep." }],
      structuredContent: {
        error: {
          code: "device-asleep",
          machineId: deviceId,
          message: "This device is asleep.",
          performed: ["click('Send')"],
        },
      },
    }));
    const createDeviceNeedsRequest = vi.fn(async () => ({
      replayed: false,
      request: { id: requestId, status: "pending" } as Request,
    }));
    const holdWait = vi.fn(async () => ({
      record: { requestId, status: "fulfilled" },
      text: "Studio Mac is ready.",
    }));

    const handlers = new DeviceToolHandlers({
      devices: {
        computerToolEnabled: vi.fn(async () => true),
        runComputerCode,
      } as unknown as ConstructorParameters<typeof DeviceToolHandlers>[0]["devices"],
      access: {} as ConstructorParameters<typeof DeviceToolHandlers>[0]["access"],
      store: {
        requests: { createDeviceNeedsRequest },
      } as unknown as NonNullable<ConstructorParameters<typeof DeviceToolHandlers>[0]["store"]>,
      deviceAsks: { pushDeviceAsk: vi.fn(async () => undefined) },
      requestHold: { admit: vi.fn(async () => 0), wait: holdWait },
      longRequestHold: async () => true,
    });

    const caller = {
      kind: "run",
      userId,
      claims: { runId, threadId, requestedBy: userId },
    } as unknown as RunCaller;

    const result = await handlers.computer_use({
      caller,
      input: { code: 'await app("Mail").click("Send"); await app("Mail").click("Archive")' },
      operationKey: "op_3",
      signal: new AbortController().signal,
    } as Parameters<DeviceToolHandlers["computer_use"]>[0]);

    expect(runComputerCode).toHaveBeenCalledTimes(1);
    expect("isError" in result ? result.isError : undefined).toBeUndefined();
    const combinedText = result.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(combinedText).toContain("did not re-run");
    expect(combinedText).toContain("click('Send')");
  });

  it("maps underscore permission_required and update_required codes with structured metadata (H2)", () => {
    const perm = inferDeviceNeedsFromError({
      code: "permission_required",
      message: "Studio Mac needs computer-use permissions.",
      machineId: deviceId,
      deviceName: "Studio Mac",
      platform: "macos",
      permission: "screen-recording",
      permissionState: "needs_restart",
    });
    expect(perm).toMatchObject({
      deviceId,
      deviceName: "Studio Mac",
      title: "Allow Screen Recording on Studio Mac",
      externalAction: { kind: "restart-app", label: "Restart Opensteer" },
      needs: [
        {
          kind: "os-permission",
          deviceId,
          deviceName: "Studio Mac",
          permission: "screen-recording",
          state: "needs_restart",
          settledOn: "device",
        },
      ],
    });

    const update = inferDeviceNeedsFromError({
      code: "update_required",
      message: "Studio Mac needs an Opensteer update.",
      machineId: deviceId,
      deviceName: "Studio Mac",
    });
    expect(update).toMatchObject({
      deviceId,
      deviceName: "Studio Mac",
      title: "Update Opensteer on Studio Mac",
      needs: [{ kind: "update", deviceId, deviceName: "Studio Mac", settledOn: "device" }],
    });
  });
});
