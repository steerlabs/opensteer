import { describe, expect, it } from "vitest";
import { ModelSelectionSchema, ThreadAccessModeSchema } from "@opensteer/core";
import {
  HarnessInstanceCatalogSchema,
  MachineSummarySchema,
  machineAccessPolicyDefault,
  type MachineSummary,
} from "@opensteer/protocol";
import type { EnvironmentSummary, HarnessSummary } from "./client.js";
import { blockedChoiceReason } from "./composer-execution.js";
import type { ExecutionSelection } from "./execution-preferences.js";
import {
  executionComputerForEnvironment,
  executionComputers,
  removedDeviceLabel,
  resolveComposerEnvironmentId,
  resolveComposerExecution,
  resolveDeviceDisplayName,
  showTaskComputerLabel,
  canStartTaskOnComputer,
  wakesForTask,
} from "./execution-computers.js";
import { visibleDeviceConnectedNotices } from "../computers/computers.js";

function makeEnvironment(
  id: string,
  kind: EnvironmentSummary["kind"],
  name: string,
  overrides: Partial<EnvironmentSummary> = {},
): EnvironmentSummary {
  return {
    can: { executeTasks: true },
    capabilities: ["filesystem"],
    connected: true,
    harnessAuthenticationAllowed: true,
    harnessCatalogs: [],
    harnessDrivers: [],
    id,
    kind,
    name,
    runnerId: `runner-${id}`,
    status: "connected",
    ...overrides,
  };
}

function makeMachine(
  id: string,
  name: string,
  overrides: Partial<MachineSummary> = {},
): MachineSummary {
  return MachineSummarySchema.parse({
    access: {
      activeSessions: [],
      preset: "allow",
      ownerReachAvailable: true,
      policy: { ...machineAccessPolicyDefault, use: true },
      revision: 1,
    },
    allowedModules: ["agents", "browser", "integrations", "shell"],
    detail: null,
    device: { form: "laptop", platform: "macos" },
    enrollmentId: `ren_${id}`,
    expiresAt: null,
    id,
    kind: "computer",
    lastSeenAt: "2026-10-01T10:00:00.000Z",
    modules: { agents: { checkedAt: null, detail: null, readiness: "ready" } },
    name,
    ownership: "mine",
    revocable: true,
    status: "online",
    ...overrides,
  });
}

describe("executionComputers", () => {
  it("lists configured computers (including offline/asleep) with Home first, and includes a switched-off computer only when selected", () => {
    const homeEnv = makeEnvironment("env-home", "main", "Home Mac", { runnerId: "rnr_home" });
    const laptopEnv = makeEnvironment("env-laptop", "local", "Laptop Env", {
      runnerId: "rnr_laptop",
    });
    const switchedOffEnv = makeEnvironment("env-off", "local", "Studio iMac", {
      can: { executeTasks: false },
      connected: true,
      runnerId: "rnr_off",
    });
    const offlineEnv = makeEnvironment("env-offline", "local", "Office Mac", {
      can: { executeTasks: false },
      connected: false,
      runnerId: "rnr_offline",
      status: "disconnected",
    });
    const asleepEnv = makeEnvironment("env-asleep", "local", "Travel Mac", {
      can: { executeTasks: false },
      connected: false,
      runnerId: "rnr_asleep",
      status: "disconnected",
    });
    const needsUpdateEnv = makeEnvironment("env-update", "main", "Home Mac", {
      can: { executeTasks: false },
      connected: true,
      runnerId: "rnr_update",
    });
    const machines = [
      makeMachine("rnr_home", "Mac mini", {
        device: { form: "compact", platform: "macos" },
        kind: "home",
        ownership: "deployment",
        revocable: false,
      }),
      makeMachine("rnr_laptop", "Alex's MacBook Pro", {
        device: { form: "laptop", platform: "macos" },
      }),
      makeMachine("rnr_off", "Studio iMac", {
        access: {
          activeSessions: [],
          preset: "allow",
          ownerReachAvailable: true,
          policy: { ...machineAccessPolicyDefault, use: true, agents: false },
          revision: 1,
        },
        capabilities: [
          {
            id: "agents",
            name: "Run tasks",
            allowed: false,
            revocable: false,
            reason: { kind: "access-off" },
            state: "disabled",
          },
          {
            id: "apps",
            name: "Screen & apps",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
          {
            id: "browser",
            name: "Browser",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
          {
            id: "files",
            name: "Files",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
        ],
        device: { form: "desktop", platform: "macos" },
      }),
      makeMachine("rnr_offline", "Office Mac", {
        capabilities: [
          {
            id: "agents",
            name: "Run tasks",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-offline" },
            state: "unavailable",
          },
          {
            id: "apps",
            name: "Screen & apps",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-offline" },
            state: "unavailable",
          },
          {
            id: "browser",
            name: "Browser",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-offline" },
            state: "unavailable",
          },
          {
            id: "files",
            name: "Files",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-offline" },
            state: "unavailable",
          },
        ],
        device: { form: "desktop", platform: "macos" },
        status: "offline",
      }),
      makeMachine("rnr_asleep", "Travel Mac", {
        asleepSince: "2026-10-01T09:50:00.000Z",
        capabilities: [
          {
            id: "agents",
            name: "Run tasks",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-asleep" },
            state: "unavailable",
          },
          {
            id: "apps",
            name: "Screen & apps",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-asleep" },
            state: "unavailable",
          },
          {
            id: "browser",
            name: "Browser",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-asleep" },
            state: "unavailable",
          },
          {
            id: "files",
            name: "Files",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-asleep" },
            state: "unavailable",
          },
        ],
        device: { form: "laptop", platform: "macos" },
        status: "offline",
      }),
      makeMachine("rnr_update", "Mac mini", {
        capabilities: [
          {
            id: "agents",
            name: "Run tasks",
            allowed: true,
            revocable: false,
            reason: { kind: "driver-update-required" },
            state: "unavailable",
          },
          {
            id: "apps",
            name: "Screen & apps",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-update-required" },
            state: "unavailable",
          },
          {
            id: "browser",
            name: "Browser",
            allowed: true,
            revocable: false,
            reason: { kind: "driver-update-required" },
            state: "unavailable",
          },
          {
            id: "files",
            name: "Files",
            allowed: true,
            revocable: false,
            reason: { kind: "driver-update-required" },
            state: "unavailable",
          },
        ],
        device: { form: "compact", platform: "macos" },
        kind: "home",
        ownership: "deployment",
        revocable: false,
        status: "needs-update",
      }),
    ];

    const configured = executionComputers({
      environments: [laptopEnv, switchedOffEnv, offlineEnv, asleepEnv, homeEnv],
      machines,
    });
    expect(configured).toEqual([
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Home · Awake",
        environmentId: "env-home",
        glyph: "compact",
        home: true,
        name: "Mac mini",
        online: true,
        runnerId: "rnr_home",
        temporary: false,
      },
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Awake",
        environmentId: "env-laptop",
        glyph: "laptop",
        home: false,
        name: "Alex's MacBook Pro",
        online: true,
        runnerId: "rnr_laptop",
        temporary: false,
      },
      {
        agentsStopped: false,
        canExecuteTasks: false,
        detail: "Asleep",
        environmentId: "env-offline",
        glyph: "desktop",
        home: false,
        name: "Office Mac",
        online: false,
        runnerId: "rnr_offline",
        temporary: false,
      },
      {
        agentsStopped: false,
        canExecuteTasks: false,
        detail: "Asleep",
        environmentId: "env-asleep",
        glyph: "laptop",
        home: false,
        name: "Travel Mac",
        online: false,
        runnerId: "rnr_asleep",
        temporary: false,
      },
    ]);

    const withSwitchedOff = executionComputers({
      environments: [laptopEnv, switchedOffEnv, homeEnv],
      machines,
      selectedEnvironmentId: "env-off",
    });
    expect(withSwitchedOff.find((c) => c.environmentId === "env-off")).toMatchObject({
      canExecuteTasks: false,
      detail: "Tasks turned off",
      name: "Studio iMac",
      online: true,
    });

    // A Runner that needs an update reports the update reason, never "Tasks turned off".
    const needsUpdate = executionComputers({
      environments: [needsUpdateEnv],
      machines,
    });
    expect(needsUpdate[0]).toMatchObject({
      canExecuteTasks: false,
      detail: "Update Opensteer on Mac mini",
      home: true,
      name: "Mac mini",
      online: true,
    });
  });

  it("uses localRunner label for the computer in front of the person", () => {
    const homeEnv = makeEnvironment("env-home", "main", "Home Mac", { runnerId: "rnr_home" });
    const laptopEnv = makeEnvironment("env-laptop", "local", "Laptop", { runnerId: "rnr_laptop" });
    const machines = [makeMachine("rnr_home", "Mac mini", { kind: "home" })];

    const list = executionComputers({
      environments: [homeEnv, laptopEnv],
      localRunner: { label: "This Mac", runnerId: "rnr_laptop" },
      machines,
    });
    expect(list.find((c) => c.environmentId === "env-laptop")?.name).toBe("This Mac");
  });

  it("shows task computer labels when off Home or when multiple computers are configured (even while asleep), and marks removed ones as Removed", () => {
    const homeEnv = makeEnvironment("env-home", "main", "Home Mac", { runnerId: "rnr_home" });
    const laptopEnv = makeEnvironment("env-laptop", "local", "Laptop", { runnerId: "rnr_laptop" });
    const offlineLaptop = makeEnvironment("env-laptop", "local", "Laptop", {
      can: { executeTasks: false },
      connected: false,
      runnerId: "rnr_laptop",
      status: "disconnected",
    });
    const switchedOffLaptop = makeEnvironment("env-off", "local", "Studio iMac", {
      can: { executeTasks: false },
      connected: true,
      runnerId: "rnr_off",
    });
    const machines = [
      makeMachine("rnr_home", "Mac mini", { kind: "home" }),
      makeMachine("rnr_laptop", "Laptop", {
        capabilities: [
          {
            id: "agents",
            name: "Run tasks",
            allowed: true,
            revocable: true,
            reason: { kind: "driver-offline" },
            state: "unavailable",
          },
          {
            id: "apps",
            name: "Screen & apps",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
          {
            id: "browser",
            name: "Browser",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
          {
            id: "files",
            name: "Files",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
        ],
        status: "offline",
      }),
      makeMachine("rnr_off", "Studio iMac", {
        capabilities: [
          {
            id: "agents",
            name: "Run tasks",
            allowed: false,
            revocable: false,
            reason: { kind: "access-off" },
            state: "disabled",
          },
          {
            id: "apps",
            name: "Screen & apps",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
          {
            id: "browser",
            name: "Browser",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
          {
            id: "files",
            name: "Files",
            allowed: true,
            revocable: true,
            reason: null,
            state: "ready",
          },
        ],
      }),
    ];

    expect(
      showTaskComputerLabel({ environmentId: "env-home", environments: [homeEnv], machines }),
    ).toBe(false);
    // Still shown when a second configured computer is offline/asleep so the label does not blink.
    expect(
      showTaskComputerLabel({
        environmentId: "env-home",
        environments: [homeEnv, offlineLaptop],
        machines,
      }),
    ).toBe(true);
    // Hidden on Home when the only other computer has Run tasks switched off.
    expect(
      showTaskComputerLabel({
        environmentId: "env-home",
        environments: [homeEnv, switchedOffLaptop],
        machines,
      }),
    ).toBe(false);
    expect(
      showTaskComputerLabel({
        environmentId: "env-home",
        environments: [homeEnv, laptopEnv],
        machines,
      }),
    ).toBe(true);
    expect(
      showTaskComputerLabel({
        environmentId: "env-off",
        environments: [homeEnv, switchedOffLaptop],
        machines,
      }),
    ).toBe(true);
    expect(
      executionComputerForEnvironment({
        environmentId: "env-removed",
        environments: [homeEnv],
        fallbackName: "Old MacBook",
        machines: [],
      }),
    ).toMatchObject({
      canExecuteTasks: false,
      detail: "Removed",
      environmentId: "env-removed",
      home: false,
      name: "Old MacBook",
      online: false,
    });
    const removedDeviceId = "dev_11111111-1111-4111-8111-111111111111" as never;
    const removedEnvId = "env_22222222-2222-4222-8222-222222222222" as never;
    const removedDevices = [
      {
        id: removedDeviceId,
        name: "Tim's iMac",
        runnerId: null,
        environmentIds: [removedEnvId],
        removedAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    expect(
      executionComputerForEnvironment({
        environmentId: removedEnvId,
        environments: [homeEnv],
        fallbackName: "Unavailable work location",
        machines: [],
        removedDevices,
      }),
    ).toMatchObject({
      canExecuteTasks: false,
      detail: "Removed",
      name: "Tim's iMac (removed)",
    });
    expect(removedDeviceLabel("Tim's iMac")).toBe("Tim's iMac (removed)");
    expect(removedDeviceLabel("Tim's iMac (removed)")).toBe("Tim's iMac (removed)");
    expect(
      resolveDeviceDisplayName({
        deviceId: removedDeviceId,
        machines: [],
        removedDevices,
      }),
    ).toBe("Tim's iMac (removed)");
    expect(
      visibleDeviceConnectedNotices(
        [
          {
            deviceId: removedDeviceId,
            name: "Tim's iMac",
            connectedAt: "2026-12-06T00:00:00.000Z",
          },
          {
            deviceId: "dev_33333333-3333-4333-8333-333333333333" as never,
            name: "Old Mac",
            connectedAt: "2026-11-20T00:00:00.000Z",
          },
        ],
        removedDeviceId,
        new Date("2026-12-07T00:00:00.000Z"),
      ),
    ).toEqual([]);
    expect(
      visibleDeviceConnectedNotices(
        [
          {
            deviceId: removedDeviceId,
            name: "Tim's iMac",
            connectedAt: "2026-12-06T00:00:00.000Z",
          },
          {
            deviceId: "dev_33333333-3333-4333-8333-333333333333" as never,
            name: "Old Mac",
            connectedAt: "2026-11-20T00:00:00.000Z",
          },
        ],
        "dev_99999999-9999-4999-8999-999999999999",
        new Date("2026-12-07T00:00:00.000Z"),
      ),
    ).toEqual([
      {
        deviceId: removedDeviceId,
        name: "Tim's iMac",
        connectedAt: "2026-12-06T00:00:00.000Z",
      },
    ]);
  });

  it("resolves composer environment from explicit pick, remembered selection, or Home default", () => {
    const homeEnv = makeEnvironment("env-home", "main", "Home Mac");
    const laptopEnv = makeEnvironment("env-laptop", "local", "Laptop");
    const rememberedLaptop = {
      environmentId: "env-laptop",
      harnessInstanceId: "hin_laptop",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "sonnet",
        options: {},
        providerId: "anthropic",
      }),
    };

    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: null,
        environments: [laptopEnv, homeEnv],
        remembered: null,
      }),
    ).toBe("env-home");

    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: null,
        environments: [laptopEnv, homeEnv],
        remembered: rememberedLaptop,
      }),
    ).toBe("env-laptop");

    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: "env-home",
        environments: [laptopEnv, homeEnv],
        remembered: rememberedLaptop,
      }),
    ).toBe("env-home");
  });

  it("re-resolves engine and model from newest history for the picked computer, falling back to its default or null when unsigned-in", () => {
    const claudeId = "hin_00000000-0000-4000-8000-000000000001";
    const codexId = "hin_00000000-0000-4000-8000-000000000002";
    const unsignedId = "hin_00000000-0000-4000-8000-000000000003";
    const harnesses: HarnessSummary[] = [
      {
        driverKind: "claude",
        enabled: true,
        environmentId: "env-laptop",
        id: claudeId,
        isDefault: true,
        name: "Claude Code",
        runtimeRevision: 1,
        sourceId: "anthropic",
        stateKind: "ambient",
      },
      {
        driverKind: "codex",
        enabled: true,
        environmentId: "env-laptop",
        id: codexId,
        isDefault: true,
        name: "Codex",
        runtimeRevision: 1,
        sourceId: "openai",
        stateKind: "ambient",
      },
      {
        driverKind: "claude",
        enabled: true,
        environmentId: "env-unsigned",
        id: unsignedId,
        isDefault: true,
        name: "Claude Code",
        runtimeRevision: 1,
        sourceId: "anthropic",
        stateKind: "ambient",
      },
    ];
    const laptopEnv = makeEnvironment("env-laptop", "local", "Laptop", {
      harnessDrivers: [
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "codex",
          readiness: "configured",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "OpenAI",
              quota: "windows",
              sourceId: "openai",
              stateKinds: ["ambient"],
            },
          ],
        },
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "claude",
          readiness: "configured",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "Anthropic",
              quota: "windows",
              sourceId: "anthropic",
              stateKinds: ["ambient"],
            },
          ],
        },
      ],
      harnessCatalogs: [
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity: {
            continuationKey: "runner:v1:8tErnQuB1d-nw979Rab9a4JN0RE_tKRvI_Rtmy45Bbo",
            driverKind: "codex",
          },
          driverKind: "codex",
          harnessInstanceId: codexId,
          models: [
            {
              displayName: "GPT-5",
              isDefault: true,
              modelId: "gpt-5",
              options: [],
              providerId: "openai",
            },
          ],
          status: "ready",
        }),
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity: {
            continuationKey: "runner:v1:XBFO4gDBdSg2fXioCLyTd-RGpc_Zcz838BvyfVUY5d0",
            driverKind: "claude",
          },
          driverKind: "claude",
          harnessInstanceId: claudeId,
          models: [
            {
              displayName: "Claude Sonnet",
              isDefault: true,
              modelId: "sonnet",
              options: [],
              providerId: "anthropic",
            },
            {
              displayName: "Claude Opus",
              isDefault: false,
              modelId: "opus",
              options: [],
              providerId: "anthropic",
            },
          ],
          status: "ready",
        }),
      ],
    });
    const unsignedEnv = makeEnvironment("env-unsigned", "local", "New Mac", {
      harnessDrivers: [
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "claude",
          readiness: "runtime-check",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "Anthropic",
              quota: "windows",
              sourceId: "anthropic",
              stateKinds: ["ambient"],
            },
          ],
        },
      ],
      harnessCatalogs: [
        HarnessInstanceCatalogSchema.parse({
          detail: "Sign in to Claude Code",
          driverKind: "claude",
          harnessInstanceId: unsignedId,
          models: [],
          setupMethods: [
            {
              connectionSlot: "primary",
              kind: "browser-code",
              label: "Subscription",
              methodId: "subscription",
            },
          ],
          status: "authentication-required",
        }),
      ],
    });
    const startsOn = (chosenEnvironmentId: string, history: readonly ExecutionSelection[]) =>
      resolveComposerExecution({
        chosenEnvironmentId,
        environments: [laptopEnv, unsignedEnv],
        executionPreferences: { history },
        harnesses,
      }).selection;

    // Without history for env-laptop, falls back to its default placement (Codex ranks first).
    expect(startsOn("env-laptop", [])).toMatchObject({
      environmentId: "env-laptop",
      harnessInstanceId: codexId,
      modelSelection: { modelId: "gpt-5", providerId: "openai" },
    });

    // With history for env-laptop, picks newest history entry for that environment.
    expect(
      startsOn("env-laptop", [
        {
          environmentId: "env-home",
          harnessInstanceId: "hin_home",
          modelSelection: ModelSelectionSchema.parse({
            modelId: "gpt-5",
            options: {},
            providerId: "openai",
          }),
        },
        {
          environmentId: "env-laptop",
          harnessInstanceId: claudeId,
          modelSelection: ModelSelectionSchema.parse({
            modelId: "opus",
            options: {},
            providerId: "anthropic",
          }),
        },
      ]),
    ).toMatchObject({
      environmentId: "env-laptop",
      harnessInstanceId: claudeId,
      modelSelection: { modelId: "opus", providerId: "anthropic" },
    });

    // A computer whose engines are not signed in yet returns null so the sign-in flow is reached.
    expect(startsOn("env-unsigned", [])).toBeNull();
  });

  it("resolveComposerExecution keys remembered history to the resolved computer when the last computer was removed", () => {
    const homeCodexId = "hin_00000000-0000-4000-8000-000000000011";
    const homeClaudeId = "hin_00000000-0000-4000-8000-000000000012";
    const removedLaptopHarnessId = "hin_00000000-0000-4000-8000-000000000013";

    const homeEnv = makeEnvironment("env-home", "main", "Home Mac", {
      harnessDrivers: [
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "codex",
          readiness: "configured",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "OpenAI",
              quota: "windows",
              sourceId: "openai",
              stateKinds: ["ambient"],
            },
          ],
        },
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "claude",
          readiness: "configured",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "Anthropic",
              quota: "windows",
              sourceId: "anthropic",
              stateKinds: ["ambient"],
            },
          ],
        },
      ],
      harnessCatalogs: [
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity: {
            continuationKey: "runner:v1:8tErnQuB1d-nw979Rab9a4JN0RE_tKRvI_Rtmy45Bbo",
            driverKind: "codex",
          },
          driverKind: "codex",
          harnessInstanceId: homeCodexId,
          models: [
            {
              displayName: "GPT-5",
              isDefault: true,
              modelId: "gpt-5",
              options: [],
              providerId: "openai",
            },
          ],
          status: "ready",
        }),
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity: {
            continuationKey: "runner:v1:XBFO4gDBdSg2fXioCLyTd-RGpc_Zcz838BvyfVUY5d0",
            driverKind: "claude",
          },
          driverKind: "claude",
          harnessInstanceId: homeClaudeId,
          models: [
            {
              displayName: "Claude Sonnet",
              isDefault: true,
              modelId: "sonnet",
              options: [],
              providerId: "anthropic",
            },
          ],
          status: "ready",
        }),
      ],
    });
    const harnesses: HarnessSummary[] = [
      {
        driverKind: "codex",
        enabled: true,
        environmentId: "env-home",
        id: homeCodexId,
        isDefault: true,
        name: "Codex",
        runtimeRevision: 1,
        sourceId: "openai",
        stateKind: "ambient",
      },
      {
        driverKind: "claude",
        enabled: true,
        environmentId: "env-home",
        id: homeClaudeId,
        isDefault: true,
        name: "Claude Code",
        runtimeRevision: 1,
        sourceId: "anthropic",
        stateKind: "ambient",
      },
    ];
    const removedLaptopEntry = {
      environmentId: "env-removed-laptop",
      harnessInstanceId: removedLaptopHarnessId,
      modelSelection: ModelSelectionSchema.parse({
        modelId: "sonnet",
        options: {},
        providerId: "anthropic",
      }),
    };
    const earlierHomeEntry = {
      environmentId: "env-home",
      harnessInstanceId: homeClaudeId,
      modelSelection: ModelSelectionSchema.parse({
        modelId: "sonnet",
        options: {},
        providerId: "anthropic",
      }),
    };

    // A first sign-in needs no saved choice, also when another account there is the default.
    for (const isDefault of [true, false])
      expect(
        resolveComposerExecution({
          environments: [homeEnv],
          executionPreferences: { history: [] },
          harnesses: harnesses
            .filter((harness) => harness.id === homeClaudeId)
            .map((harness) => ({ ...harness, isDefault })),
        }).selection,
      ).toMatchObject(earlierHomeEntry);

    // The free model a first task started on is no choice: the person's own account takes over.
    const starter = {
      environmentId: "env-home",
      harnessInstanceId: "hin_starter",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "big-pickle",
        options: {},
        providerId: "opencode",
      }),
    };
    expect(
      resolveComposerExecution({
        environments: [homeEnv],
        executionPreferences: { history: [starter, earlierHomeEntry] },
        harnesses,
      }).selection,
    ).toMatchObject(earlierHomeEntry);

    // Last task ran on a laptop that was then removed, with no Home history:
    // falls back to Home's default placement instead of blocking on the removed laptop.
    const fellBackToDefault = resolveComposerExecution({
      environments: [homeEnv],
      executionPreferences: { history: [removedLaptopEntry] },
      harnesses,
    });
    expect(fellBackToDefault.environmentId).toBe("env-home");
    expect(fellBackToDefault.computers.selected?.environmentId).toBe("env-home");
    expect(fellBackToDefault.computers.options).toEqual([fellBackToDefault.computers.selected]);
    expect(fellBackToDefault.blocked).toBeNull();
    expect(fellBackToDefault.selection).toMatchObject({
      environmentId: "env-home",
      harnessInstanceId: homeCodexId,
      modelSelection: { modelId: "gpt-5", providerId: "openai" },
    });

    // When an earlier Home history entry exists behind the removed laptop, restores it.
    const fellBackToHomeHistory = resolveComposerExecution({
      environments: [homeEnv],
      executionPreferences: { history: [removedLaptopEntry, earlierHomeEntry] },
      harnesses,
    });
    expect(fellBackToHomeHistory.environmentId).toBe("env-home");
    expect(fellBackToHomeHistory.blocked).toBeNull();
    expect(fellBackToHomeHistory.selection).toMatchObject({
      environmentId: "env-home",
      harnessInstanceId: homeClaudeId,
      modelSelection: { modelId: "sonnet", providerId: "anthropic" },
    });

    // A stop can arrive before the computer's previously runnable catalog changes.
    const stopped = resolveComposerExecution({
      chosen: earlierHomeEntry,
      environments: [{ ...homeEnv, agentsStoppedSince: "2026-10-01T09:45:00.000Z" }],
      executionPreferences: { history: [] },
      harnesses,
    });
    expect(stopped.computers.selected?.agentsStopped).toBe(true);
    expect(stopped.runnable).toEqual([]);
    expect(stopped.selection).toBeNull();
    expect(stopped.blocked).toEqual(earlierHomeEntry);

    // A broken choice on the active computer itself still blocks rather than silently switching.
    const brokenOnActiveComputer = resolveComposerExecution({
      environments: [homeEnv],
      executionPreferences: {
        history: [
          {
            environmentId: "env-home",
            harnessInstanceId: "hin_00000000-0000-4000-8000-000000000099",
            modelSelection: ModelSelectionSchema.parse({
              modelId: "missing",
              options: {},
              providerId: "openai",
            }),
          },
        ],
      },
      harnesses,
    });
    expect(brokenOnActiveComputer.environmentId).toBe("env-home");
    expect(brokenOnActiveComputer.selection).toBeNull();
    expect(brokenOnActiveComputer.blocked).toMatchObject({
      environmentId: "env-home",
      harnessInstanceId: "hin_00000000-0000-4000-8000-000000000099",
    });
  });

  it("keeps the person's model on the new main computer and says it needs a sign-in", () => {
    const claude = "hin_00000000-0000-4000-8000-000000000021";
    const opencode = "hin_00000000-0000-4000-8000-000000000022";
    const driver = (driverKind: "claude" | "opencode", sourceId: string) => ({
      accessModes: [...ThreadAccessModeSchema.options],
      driverKind,
      readiness: "configured" as const,
      sources: [
        {
          fields: [],
          kind: "first-party" as const,
          label: driverKind,
          quota: "windows" as const,
          sourceId,
          stateKinds: ["ambient" as const],
        },
      ],
    });
    const cloud = makeEnvironment("env-cloud", "main", "Cloud Computer", {
      managedWorkspace: true,
      harnessDrivers: [driver("claude", "anthropic"), driver("opencode", "opencode")],
      harnessCatalogs: [
        HarnessInstanceCatalogSchema.parse({
          detail: "Sign in to Claude Code",
          driverKind: "claude",
          harnessInstanceId: claude,
          models: [],
          setupMethods: [],
          status: "authentication-required",
        }),
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity: {
            continuationKey: "runner:v1:XBFO4gDBdSg2fXioCLyTd-RGpc_Zcz838BvyfVUY5d0",
            driverKind: "opencode",
          },
          driverKind: "opencode",
          harnessInstanceId: opencode,
          models: [
            {
              displayName: "Hy4.1 flash Free",
              isDefault: true,
              modelId: "hy4-flash-free",
              options: [],
              providerId: "opencode",
            },
          ],
          status: "ready",
        }),
      ],
    });
    const harnesses = (
      [
        ["claude", claude, "anthropic", "Claude Code"],
        ["opencode", opencode, "opencode", "OpenCode"],
      ] as const
    ).map(([driverKind, id, sourceId, name]): HarnessSummary => ({
      driverKind,
      enabled: true,
      environmentId: "env-cloud",
      id,
      isDefault: true,
      name,
      runtimeRevision: 1,
      sourceId,
      stateKind: "ambient",
    }));
    const opus = {
      environmentId: "env-cloud",
      harnessInstanceId: claude,
      modelSelection: ModelSelectionSchema.parse({
        modelId: "claude-opus-5-6",
        options: {},
        providerId: "anthropic",
      }),
    };
    const box = (history: readonly ExecutionSelection[]) =>
      resolveComposerExecution({
        environments: [cloud],
        executionPreferences: { history },
        harnesses,
      });
    const moved = box([opus]);
    expect(moved.selection).toBeNull();
    expect(moved.blocked).toEqual(opus);
    expect(moved.blockedPlacement).toMatchObject({ availability: "authentication-required" });
    expect(blockedChoiceReason(moved)).toBe(
      "Sign in to Claude Code, or choose another AI to start.",
    );
    // The first hour of somebody who has no AI of their own.
    expect(box([]).selection?.modelSelection.modelId).toBe("hy4-flash-free");
    // They have one, on a computer that is no longer the main one.
    expect(box([{ ...opus, environmentId: "env-mac" }]).selection).toBeNull();
  });

  it("marks temporary computers in executionComputers without hiding them", () => {
    const homeEnv = makeEnvironment("env-home", "main", "Mac mini", { runnerId: "rnr_home" });
    const tempOnlineEnv = makeEnvironment("env-temp-on", "local", "Cloud box", {
      runnerId: "rnr_temp_on",
    });
    const tempOfflineEnv = makeEnvironment("env-temp-off", "local", "Shutting down", {
      can: { executeTasks: false },
      connected: false,
      runnerId: "rnr_temp_off",
      status: "disconnected",
    });
    const computers = executionComputers({
      environments: [homeEnv, tempOnlineEnv, tempOfflineEnv],
      machines: [
        makeMachine("rnr_home", "Mac mini", {
          kind: "home",
          ownership: "deployment",
          revocable: false,
        }),
        makeMachine("rnr_temp_on", "Cloud box", {
          lifecycle: "temporary",
          status: "online",
        }),
        makeMachine("rnr_temp_off", "Shutting down", {
          lifecycle: "temporary",
          status: "offline",
        }),
      ],
    });
    expect(computers.map(({ detail, name, temporary }) => ({ detail, name, temporary }))).toEqual([
      { detail: "Home · Awake", name: "Mac mini", temporary: false },
      { detail: "Temporary · Awake", name: "Cloud box", temporary: true },
      {
        detail: "Temporary · Not responding · removed if not back within 10 minutes",
        name: "Shutting down",
        temporary: true,
      },
    ]);
    // Listed, but not selectable for a new task.
    expect(computers.find(({ name }) => name === "Shutting down")?.canExecuteTasks).toBe(false);
  });

  it("marks agentsStopped computers cleanly on ExecutionComputer", () => {
    const stoppedEnv = makeEnvironment("env-stopped", "local", "Studio Mac", {
      agentsStoppedSince: "2026-10-01T09:45:00.000Z",
      can: { executeTasks: true },
      connected: true,
      runnerId: "rnr_stopped",
    });
    const computers = executionComputers({
      environments: [stoppedEnv],
      machines: [makeMachine("rnr_stopped", "Studio Mac")],
      now: new Date("2026-10-01T10:00:00.000Z"),
    });
    expect(computers[0]).toMatchObject({
      agentsStopped: true,
      canExecuteTasks: true,
      detail: expect.stringContaining("Stopped on Studio Mac"),
      online: true,
    });
  });

  it("falls back for an offline remembered computer, keeps an explicit pick pinned and blocked if it disconnects, and allows both once connected", () => {
    const homeEnv = makeEnvironment("env-home", "main", "Mac mini", { runnerId: "rnr_home" });
    const gone = makeEnvironment("env-temp-off", "local", "Shutting down", {
      can: { executeTasks: false },
      connected: false,
      runnerId: "rnr_temp_off",
      status: "disconnected",
    });
    const asleep = makeEnvironment("env-asleep", "local", "Laptop", {
      can: { executeTasks: false },
      connected: false,
      runnerId: "rnr_asleep",
      status: "disconnected",
    });
    const machines = [
      makeMachine("rnr_temp_off", "Shutting down", { lifecycle: "temporary", status: "offline" }),
      makeMachine("rnr_asleep", "Laptop", { status: "offline" }),
    ];
    const environments = [homeEnv, gone, asleep];
    const selectionOn = (environmentId: string) => ({
      environmentId,
      harnessInstanceId: "hin_00000000-0000-4000-8000-000000000055",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "sonnet",
        options: {},
        providerId: "anthropic",
      }),
    });
    // A remembered choice on an offline computer falls back automatically to Home.
    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: null,
        environments,
        machines,
        remembered: selectionOn("env-temp-off"),
      }),
    ).toBe("env-home");
    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: null,
        environments,
        machines,
        remembered: selectionOn("env-asleep"),
      }),
    ).toBe("env-home");
    // An explicit pick this visit stays pinned to that computer while it still exists so Send
    // blocks rather than silently redirecting the draft to Home's files and accounts.
    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: "env-asleep",
        environments,
        machines,
        remembered: null,
      }),
    ).toBe("env-asleep");
    const pinnedOffline = resolveComposerExecution({
      chosen: selectionOn("env-asleep"),
      chosenEnvironmentId: "env-asleep",
      environments,
      executionPreferences: { history: [] },
      harnesses: [],
      machines,
    });
    expect(pinnedOffline.environmentId).toBe("env-asleep");
    expect(pinnedOffline.computers.selected).toMatchObject({
      environmentId: "env-asleep",
      online: false,
    });
    expect(pinnedOffline.computers.options).toContain(pinnedOffline.computers.selected);
    expect(pinnedOffline.selection).toBeNull();
    expect(pinnedOffline.blocked).toEqual(selectionOn("env-asleep"));
    // Once removed completely, an explicit pick falls back cleanly to Home.
    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: "env-removed",
        environments,
        machines,
        remembered: null,
      }),
    ).toBe("env-home");
    // Back online, both can be chosen cleanly.
    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: null,
        environments: [homeEnv, { ...gone, connected: true, status: "connected" }, asleep],
        machines,
        remembered: selectionOn("env-temp-off"),
      }),
    ).toBe("env-temp-off");
    expect(
      resolveComposerEnvironmentId({
        chosen: null,
        chosenEnvironmentId: null,
        environments: [homeEnv, gone, { ...asleep, connected: true, status: "connected" }],
        machines,
        remembered: selectionOn("env-asleep"),
      }),
    ).toBe("env-asleep");
  });
});

it("starts a task on a computer that sleeps only where its Home wakes it for one", () => {
  const away = (can: EnvironmentSummary["can"], change: Partial<EnvironmentSummary> = {}) =>
    executionComputers({
      environments: [
        makeEnvironment("env-cloud", "main", "Cloud Computer", {
          can,
          connected: false,
          managedWorkspace: true,
          status: "disconnected",
          ...change,
        }),
      ],
      machines: [],
    })[0]!;
  const asleep = away({ executeTasks: true, wakeWorkspace: true });
  expect([canStartTaskOnComputer(asleep), wakesForTask(asleep)]).toEqual([true, true]);
  // Shut down or not known to sleep, stopped by the person, or a Mac with its lid closed.
  for (const computer of [
    away({ executeTasks: false, wakeWorkspace: true }),
    away(
      { executeTasks: true, wakeWorkspace: true },
      { agentsStoppedSince: "2026-02-04T01:00:00Z" },
    ),
    away({ executeTasks: true }, { managedWorkspace: undefined }),
  ])
    expect([canStartTaskOnComputer(computer), wakesForTask(computer)]).toEqual([false, false]);
  const awake = away({ executeTasks: true }, { connected: true, status: "connected" });
  expect([canStartTaskOnComputer(awake), wakesForTask(awake)]).toEqual([true, false]);
});

it("offers wake only for an offline, eligible, linked device and grants no execution rights", () => {
  const asleep = makeEnvironment("env-linux", "local", "Linux", {
    can: { executeTasks: false, wakeWorkspace: true },
    connected: false,
    status: "disconnected",
  });
  const check = (change: Partial<EnvironmentSummary>) =>
    executionComputers({
      environments: [{ ...asleep, ...change }],
      machines: [],
      selectedEnvironmentId: asleep.id,
    })[0]!;
  expect(check({})).toMatchObject({
    canWakeWorkspace: true,
    canExecuteTasks: false,
    online: false,
  });
  expect(check({ kind: "main" }).canWakeWorkspace).toBeUndefined();
  expect(check({ kind: "main", managedWorkspace: true })).toMatchObject({
    home: true,
    canWakeWorkspace: true,
    canExecuteTasks: false,
  });
  expect(
    check({ kind: "main", managedWorkspace: true, can: { executeTasks: false } }).canWakeWorkspace,
  ).toBeUndefined();
  expect(
    check({ kind: "main", managedWorkspace: true, connected: true, can: { executeTasks: true } })
      .detail,
  ).toBe("On");
  expect(check({ connected: true }).canWakeWorkspace).toBeUndefined();
  expect(check({ runnerId: null }).canWakeWorkspace).toBeUndefined();
  expect(check({ agentsStoppedSince: "2026-02-04T01:00:00Z" }).canWakeWorkspace).toBeUndefined();
  expect(check({ can: { executeTasks: false } }).canWakeWorkspace).toBeUndefined();
});

it("matches devices whose own id differs from their selfRunnerId", () => {
  const main = makeEnvironment("env-main", "main", "Home", { runnerId: "rnr_main" });
  const off = makeEnvironment("env-off", "local", "Companion", {
    can: { executeTasks: false },
    runnerId: "rnr_off",
  });
  const machines: MachineSummary[] = [
    {
      ...makeMachine("dev_main", "Studio", { kind: "home" }),
      selfRunnerId: "rnr_main" as never,
    },
    {
      ...makeMachine("dev_off", "MacBook Pro 2", {
        access: {
          activeSessions: [],
          preset: "allow",
          ownerReachAvailable: true,
          policy: { ...machineAccessPolicyDefault, use: true, agents: false },
          revision: 1,
        },
      }),
      selfRunnerId: "rnr_off" as never,
    },
  ];
  expect(executionComputers({ environments: [off, main], machines }).map((c) => c.name)).toEqual([
    "Studio",
  ]);
});
