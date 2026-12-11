import { createId, DeviceIdSchema, emptyExecutionPreferences, type Thread } from "@opensteer/core";
import { type OpensteerStore } from "@opensteer/database";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AdministrationService,
  type AdministrationDependencies,
} from "../administration/administration-service.js";
import {
  AdministrationToolHandlers,
  administrationToolHandlers,
} from "./handlers/administration.js";
import type { AgentToolHandlers } from "./handlers/types.js";
import type { AgentCaller } from "./agent-caller.js";
import { OpensteerMcpService } from "./opensteer-mcp-service.js";

const userId = createId("user");
let owner: Awaited<
  ReturnType<typeof import("../runtime/personal-owner.test-support.js").createPersonalOwnerFixture>
>;
beforeAll(async () => {
  owner = await (
    await import("../runtime/personal-owner.test-support.js")
  ).createPersonalOwnerFixture(userId);
});
afterAll(async () => {
  await owner?.close();
});
function fixture() {
  // The Home's own computer as its database holds it: the main Runner and its environment.
  const { environmentId, runnerId: machineId } = owner.resources!;
  const harnessInstanceId = createId("harnessInstance"),
    profileId = createId("browserProfile"),
    grantId = crypto.randomUUID();
  const deviceId = DeviceIdSchema.parse(machineId);
  const harness = {
    id: harnessInstanceId,
    environmentId,
    name: "Engine",
    driverKind: "codex",
    enabled: true,
    isDefault: true,
    config: { apiKey: "secret", models: {} },
    runtimeRevision: 1,
    sourceId: "own",
    stateKind: "ambient",
  };
  const connectionId = createId("agentConnection");
  let caller: AgentCaller = {
    kind: "connection",
    grant: { scope: "everything" },
    grantRevision: 1,
    key: `connection:${connectionId}`,
    connectionId,
    userId,

    accessMode: "full-access",
  };
  const realtime = { broadcast: vi.fn(), publish: vi.fn(), publishNotificationPreference: vi.fn() };
  const store = {
    database: owner.database,
    replayAdministrationCommand: vi.fn(async () => undefined),

    listEnvironmentsForUser: vi.fn<OpensteerStore["listEnvironmentsForUser"]>((user) =>
      owner.store.listEnvironmentsForUser(user),
    ),
    listAgentHarnessInstancesForUser: vi.fn(async () => [harness]),
    listHarnessInstances: vi.fn(async () => [harness]),
    getHarnessInstance: vi.fn(async () => harness),
    updateHarnessInstance: vi.fn(async () => harness),
    getExecutionPreferences: vi.fn(async () => emptyExecutionPreferences),
    rememberExecutionChoice: vi.fn(async () => ({
      ...emptyExecutionPreferences,
      accessMode: "approval-required",
    })),
    listDevices: vi.fn<OpensteerStore["listDevices"]>(async () => ({
      devices: [
        {
          id: deviceId,
          deploymentId: owner.deployment.id,
          name: "Mac",
          kind: "home",
          platform: "macos",
          form: "desktop",
          ownerKind: "user",
          ownerUserId: userId,
          accessPolicy: machineAccessPolicyDefault,
          accessPolicyRevision: 1,
          facts: { permissions: {} },
          factsReportedAt: null,
          asleepSince: null,
          removedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      nextCursor: null,
    })),
    listDeviceDrivers: vi.fn<OpensteerStore["listDeviceDrivers"]>(async () => [
      { deviceId, runnerId: machineId, role: "self", generation: 1, detachedAt: null },
    ]),
    listRunners: vi.fn(async () => ({
      runners: [
        {
          id: machineId,
          name: "Mac",
          lastSeenAt: null,
          revokedAt: null,
          kind: "main",
          ownerKind: "deployment",
          capabilities: ["shell"],
          accessPolicy: { reach: "nobody", commands: false, forwarding: false, shares: [] },
          allowedModules: ["agents"],
          moduleDescriptors: {},
        },
      ],
      nextCursor: null,
    })),
    effectiveMachineOwner: vi.fn(async () => ({ effectiveOwner: userId })),
    listActiveShellSessions: vi.fn(async () => []),

    renameDevice: vi.fn<OpensteerStore["renameDevice"]>(),
    notificationState: {
      timeZoneFor: vi.fn(async () => null),
      setTimeZone: vi.fn(async () => "UTC"),
    },
    ownerProfile: { read: vi.fn(async () => ({ ownerId: userId, name: "Ada", account: null })) },
  };
  const deps = {
    integrations: { devices: { deviceConnections: async () => [] } },
    store,
    realtime,
    channels: {
      service: {
        setConnectionStatus: vi.fn(),
        dashboard: vi.fn(async () => ({ connections: [], accounts: [], bindings: [] })),
      },
    },
    browser: {
      renameProfile: vi.fn(async () => ({ id: profileId, name: "Work", token: "secret" })),
      listAgentProfiles: vi.fn(async () => [{ id: profileId, name: "Work", home: null }]),
    },
    browserSources: { listState: vi.fn(async () => ({ sources: [], sites: [] })) },
    runners: {
      isRunnerConnected: vi.fn(() => true),
      asleepSince: vi.fn(() => null),
      agentsStoppedSince: vi.fn(() => null),
      moduleReadiness: vi.fn(() => undefined),
    },
    computerApps: {
      status: vi.fn(() => []),
      attached: vi.fn(() => false),
      deviceStatus: vi.fn(() => null),
    },
  };
  const service = new AdministrationService(deps as unknown as AdministrationDependencies, vi.fn());
  const handlers = {
    ...administrationToolHandlers(new AdministrationToolHandlers(service)),
    // The removal is the person's own command, sent through the door: its result is the door's.
    opensteer_plugin_remove: vi.fn(async () => ({
      status: "done" as const,
      result: { type: "plugins.remove" as const },
    })),
    opensteer_plugin_list: async () => ({ local: [], plugins: [], cursor: null }),
  };
  const mcp = new OpensteerMcpService({
    callers: { authenticate: async () => caller },
    handlers: handlers as unknown as AgentToolHandlers,
    store: {} as never,
  });
  const inputs = {
    opensteer_plugin_remove: { pluginId: "tv" },
  };
  const asNativeRun = () => {
    caller = {
      kind: "run",
      key: "run:test",
      userId,
      accessMode: caller.accessMode,
      thread: { id: createId("thread") } as Thread,
      claims: {} as never,
    };
  };
  return {
    mcp,
    service,
    deps,
    inputs,
    profileId,
    grantId,
    userId,
    machineId,
    caller: () => caller,
    asNativeRun,
    setCaller: (value: AgentCaller) => {
      caller = value;
    },
  };
}
// The administration tools A5 removed are Home commands now (opensteer_command); what stays.
const mutations = ["opensteer_plugin_remove"] as const;
const reads = ["computer_list", "browser_profile_list", "opensteer_plugin_list"] as const;
async function expectRemoved(
  f: ReturnType<typeof fixture>,
  name: string,
  input: Record<string, unknown>,
) {
  const options = { operationKey: "verify-removed" };
  const removed = await f.mcp.callToolResult("token", name, input, options);
  const unknown = await f.mcp.callToolResult("token", "unknown_fixture_tool", input, options);
  expect(JSON.stringify(removed)).toBe(JSON.stringify(unknown));
  expect(removed).toMatchObject({
    isError: true,
    structuredContent: { error: { code: "not_found" } },
  });
}

describe("administration through the MCP service", () => {
  it.each(mutations)("executes %s for a full-access Run only", async (name) => {
    const f = fixture();
    await expectRemoved(f, name, f.inputs[name]);
    f.setCaller({ ...f.caller(), accessMode: "approval-required" });
    await expectRemoved(f, name, f.inputs[name]);
    f.setCaller({ ...f.caller(), accessMode: "full-access" });
    f.asNativeRun();
    expect(
      await f.mcp.callTool("token", name, f.inputs[name], { operationKey: "write" }),
    ).toMatchObject({ status: "done", result: { type: "plugins.remove" } });
    f.setCaller({ ...f.caller(), accessMode: "approval-required" });
    await expect(
      f.mcp.callTool("token", name, f.inputs[name], { operationKey: "write" }),
    ).rejects.toThrow("Changing settings requires full-access");
  });
  it.each(reads)("allows %s for a Run without full access", async (name) => {
    const f = fixture();
    await expectRemoved(f, name, {});
    f.asNativeRun();
    f.setCaller({ ...f.caller(), accessMode: "approval-required" });
    expect(await f.mcp.callTool("token", name, {}, { operationKey: "read" })).toBeDefined();
  });
  it("names the hosting computer once, by the same ID as its tools", async () => {
    const f = fixture();
    await expectRemoved(f, "computer_list", {});
    f.asNativeRun();
    expect(
      await f.mcp.callTool("token", "computer_list", {}, { operationKey: "computers" }),
    ).toMatchObject({
      computers: [{ computerId: f.machineId, hosting: true, canRunTasks: true }],
    });
  });
});
