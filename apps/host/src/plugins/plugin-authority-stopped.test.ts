import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createId } from "@opensteer/core";
import { PluginStore, type OpensteerStore, type PluginAgentStore } from "@opensteer/database";
import { pluginComputerStoppedReason } from "./engine-protocol.js";
import { PluginAuthority, type OwnCall } from "./plugin-authority.js";

beforeEach(() => {
  vi.spyOn(PluginStore.prototype, "inventoryPage").mockResolvedValue({
    items: [],
    nextCursor: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("holds workflow and unattended plugin calls while the computer is stopped and resumes them afterwards", async () => {
  const owner = createId("user");
  vi.spyOn(PluginStore.prototype, "get").mockResolvedValue({
    version: { sandbox: { deploymentId: "v1" } },
  } as never);
  let stopped = true;
  const authority = new PluginAuthority({
    store: {} as OpensteerStore,
    settings: {
      settings: async () => [
        {
          pluginId: "app_test",
          access: "all",
          decision: "allow",
          tools: { kind: "all" },
          askUnlisted: false,
          linkedAccounts: ["acc_open"],
          accountRules: [{ accountId: "acc_open", decision: "allow", tools: { kind: "all" } }],
        },
      ],
    } as unknown as PluginAgentStore,
    owner: async () => owner,
    computerStopped: () => stopped,
  });

  const pinnedCall = async (execution: string, own: OwnCall, write: boolean) => {
    authority.pinOwnerCall(execution, owner, "app_test", "v1", undefined, own);
    return authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "call",
      plugin: "app_test",
      version: "v1",
      execution,
      tool: "send",
      write,
      userAccounts: ["acc_open"],
    });
  };

  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "personWorkflow",
      plugin: "app_test",
    }),
  ).toMatchObject({ allowed: false, reason: pluginComputerStoppedReason });

  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "call",
      plugin: "app_test",
      workflowRun: "wfr_1",
    }),
  ).toMatchObject({ allowed: false, reason: pluginComputerStoppedReason });

  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "call",
      plugin: "app_test",
      scheduledExecution: "pex_1",
    }),
  ).toMatchObject({ allowed: false, reason: pluginComputerStoppedReason });

  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "background",
      plugin: "app_test",
    }),
  ).toMatchObject({ allowed: false, reason: pluginComputerStoppedReason });

  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "webhook",
      plugin: "app_test",
    }),
  ).toMatchObject({ allowed: false, reason: pluginComputerStoppedReason });

  expect(
    await pinnedCall("owner:unattended", { unattended: true, readOnly: false }, true),
  ).toMatchObject({ allowed: false, reason: pluginComputerStoppedReason });

  // Read-only surfaces and interactive calls remain available while stopped.
  expect(
    await pinnedCall("owner:surface", { unattended: true, readOnly: true }, false),
  ).toMatchObject({ allowed: true });
  expect(
    await pinnedCall("owner:person", { unattended: false, readOnly: false }, true),
  ).toMatchObject({ allowed: true });

  stopped = false;
  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "personWorkflow",
      plugin: "app_test",
    }),
  ).toMatchObject({ allowed: true });
  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "background",
      plugin: "app_test",
    }),
  ).toMatchObject({ allowed: true });
  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "webhook",
      plugin: "app_test",
    }),
  ).toMatchObject({ allowed: true });
  expect(
    await pinnedCall("owner:unattended", { unattended: true, readOnly: false }, true),
  ).toMatchObject({ allowed: true });
});
