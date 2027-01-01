import {
  AgentGrantSchema,
  createId,
  everythingAgentGrant,
  HarnessIdSchema,
  HarnessInstanceIdSchema,
  includedAiModel,
  includedAiName,
  includedAiProvider,
  ModelSelectionSchema,
} from "@opensteer/core";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as includedAi from "../agents/included-ai.js";
import { commandHome } from "../commands/command-home.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (close.length) await close.shift()!();
});

function includedCatalog(harnessInstanceId: string) {
  return HarnessInstanceCatalogSchema.parse({
    driverKind: "pi",
    harnessInstanceId,
    status: "ready",
    continuationIdentity: {
      driverKind: "pi",
      continuationKey: `runner:v1:${"b".repeat(43)}`,
    },
    connections: [
      {
        connectionSlot: "primary",
        label: includedAiName,
        status: "connected",
        authKind: "api-key",
        logoutSupported: false,
      },
    ],
    setupMethods: [],
    subProviders: [],
    models: [
      {
        providerId: includedAiProvider,
        modelId: includedAiModel,
        nativeModelId: includedAiModel,
        displayName: includedAiName,
        isDefault: true,
        options: [],
      },
    ],
    lightModel: {
      providerId: includedAiProvider,
      modelId: includedAiModel,
      options: {},
    },
  });
}

async function setupIncludedFixture() {
  const home = await commandHome(close);
  const { host, machine } = home;
  const environmentId = machine.environmentId;
  const included = await host.store.createHarnessInstance({
    config: { includedAi: true },
    driverKind: HarnessIdSchema.parse("pi"),
    environmentId,
    name: includedAiName,
    sourceId: "anthropic",
    stateKind: "isolated",
  });
  const ownPi = await host.store.createHarnessInstance({
    config: {},
    driverKind: HarnessIdSchema.parse("pi"),
    environmentId,
    name: "Own Anthropic Key",
    sourceId: "anthropic",
    stateKind: "isolated",
  });
  const catalog = includedCatalog(included.id);
  await host.store.database
    .insertInto("harnessCatalogs")
    .values({
      environmentId,
      harnessInstanceId: included.id,
      catalog: JSON.stringify(catalog) as never,
      capturedAt: new Date(),
      lastReadyAt: new Date(),
      retained: false,
    })
    .execute();
  const expectIncludedIntact = async () => {
    const row = await host.store.getHarnessInstance(included.id);
    expect(row?.enabled).toBe(true);
    expect(row?.name).toBe(includedAiName);
    expect(row?.extraModels ?? []).toEqual([]);
    const storedCatalog = await host.store.database
      .selectFrom("harnessCatalogs")
      .select("harnessInstanceId")
      .where("environmentId", "=", environmentId)
      .where("harnessInstanceId", "=", included.id)
      .executeTakeFirst();
    expect(storedCatalog?.harnessInstanceId).toBe(included.id);
  };
  await expectIncludedIntact();
  return { home, environmentId, included, ownPi, expectIncludedIntact };
}

describe("Included AI profile administration guard (Find B)", () => {
  it("lets the guest turn off an ended account without deleting it or detaching an open task", async () => {
    let policy!: ReturnType<typeof includedAi.homeAiPolicy>;
    vi.spyOn(includedAi, "loadHomeAiPolicy").mockImplementationOnce(async (main) => {
      policy = includedAi.homeAiPolicy(main, true);
      policy.prepare("waiting");
      policy.receive("waiting");
      return { ...policy, beforeLease: async (lease) => policy.prepare(lease) };
    });
    const { home, environmentId, included, ownPi } = await setupIncludedFixture();
    const { api, store, ownerId } = home.host;
    const target = { environmentId, harnessInstanceId: included.id };
    const switchAccount = (enabled: boolean) =>
      api["commands.dispatch"]({
        ...target,
        type: "harness.enabled.set",
        enabled,
        idempotencyKey: randomUUID(),
      });
    const read = async () => {
      const result = await api["resources.detail.get"]({ kind: "harness" });
      if (!result.ok || result.data.data.kind !== "harness") throw new Error("No accounts");
      const rows = result.data.data.harnesses;
      expect(rows.find((row) => row.id === ownPi.id)).not.toHaveProperty("includedAi");
      return rows.find((row) => row.id === included.id);
    };
    const { thread } = await store.createThread({
      ...target,
      createdBy: ownerId,
      idempotencyKey: randomUUID(),
      modelSelection: ModelSelectionSchema.parse({
        modelId: includedAiModel,
        providerId: includedAiProvider,
        options: {},
      }),
      title: "Still open",
    });
    expect(await switchAccount(false)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(await read()).toMatchObject({ includedAi: "managed" });
    // Losing the lease reports an end too, without a fresh answer from the Account.
    policy.receive("ended");
    expect(await read()).toMatchObject({ includedAi: "managed" });
    expect(await switchAccount(false)).toMatchObject({ ok: false, error: { code: "conflict" } });
    policy.prepare("ended");
    expect(policy.receive("ended").changed).toBe(true);
    expect(await read()).toMatchObject({ includedAi: "ended" });
    const agent = await home.connect(everythingAgentGrant, "ended-included-guard");
    const attempt = await home.call(agent.client, "opensteer_command", {
      command: { ...target, type: "harness.enabled.set", enabled: false },
    });
    expect(attempt.structuredContent).toMatchObject({ error: { code: "conflict" } });
    expect(await store.getHarnessInstance(included.id)).toMatchObject({ enabled: true });
    expect(await switchAccount(false)).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ enabled: false, includedAi: "ended", isDefault: false });
    expect(await store.getHarnessInstance(ownPi.id)).toMatchObject({ isDefault: true });
    expect(await store.getThreadForOwner(thread.id, ownerId)).toMatchObject({
      harnessInstanceId: included.id,
      title: "Still open",
    });
    expect(await switchAccount(true)).toMatchObject({ ok: false, error: { code: "conflict" } });
  }, 60_000);

  it("refuses disabling included AI via the Settings button road (HostApiClient commands.dispatch)", async () => {
    const { home, environmentId, included, expectIncludedIntact } = await setupIncludedFixture();
    const result = await home.host.api["commands.dispatch"]({
      type: "harness.enabled.set",
      environmentId,
      harnessInstanceId: included.id,
      enabled: false,
      idempotencyKey: randomUUID(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("conflict");
      expect(result.error.message).toBe("Opensteer manages this AI.");
    }
    await expectIncludedIntact();
  }, 60_000);

  it("refuses mutating included AI via direct RPC commands.dispatch", async () => {
    const { home, environmentId, included, expectIncludedIntact } = await setupIncludedFixture();
    for (const command of [
      {
        type: "harness.enabled.set",
        environmentId,
        harnessInstanceId: included.id,
        enabled: false,
      },
      {
        type: "harness.rename",
        environmentId,
        harnessInstanceId: included.id,
        name: "Renamed Included AI",
      },
      {
        type: "harness.extraModels.set",
        environmentId,
        harnessInstanceId: included.id,
        modelIds: ["claude-sonnet-5-5"],
      },
      {
        type: "harness.default.set",
        environmentId,
        harnessInstanceId: included.id,
      },
      {
        type: "harness.model.configure",
        environmentId,
        harnessInstanceId: included.id,
        nativeModelId: includedAiModel,
        settings: { contextWindow: 64_000 },
      },
    ] as const) {
      const response = await fetch(new URL("/v1/rpc/commands.dispatch", home.host.origin), {
        method: "POST",
        headers: { ...home.host.ownerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: randomUUID(), ...command }),
      });
      expect(response.status, command.type).toBe(409);
      expect(await response.json(), command.type).toMatchObject({
        error: { code: "conflict", message: "Opensteer manages this AI." },
      });
    }
    await expectIncludedIntact();
  }, 60_000);

  it("refuses disabling or mutating included AI via opensteer_command without approval and keeps selected grants hidden", async () => {
    const { home, environmentId, included, ownPi, expectIncludedIntact } =
      await setupIncludedFixture();
    const fullRun = await home.runFor("full-access", "full-run-included-guard");
    const everything = await home.connect(everythingAgentGrant, "everything-included-guard");
    const selected = await home.connect(
      AgentGrantSchema.parse({ scope: "selected", tasks: true, resources: [] }),
      "selected-included-guard",
    );

    for (const [label, agent] of [
      ["full-access Run", fullRun],
      ["everything connection", everything.client],
    ] as const) {
      for (const command of [
        {
          type: "harness.enabled.set",
          environmentId,
          harnessInstanceId: included.id,
          enabled: false,
        },
        {
          type: "harness.rename",
          environmentId,
          harnessInstanceId: included.id,
          name: "Agent Rename",
        },
        {
          type: "harness.extraModels.set",
          environmentId,
          harnessInstanceId: included.id,
          modelIds: ["claude-sonnet-5-5"],
        },
        {
          type: "harness.default.set",
          environmentId,
          harnessInstanceId: included.id,
        },
      ] as const) {
        const result = await home.call(agent, "opensteer_command", { command });
        expect(result.isError, `${label} ${command.type}`).toBe(true);
        expect(result.structuredContent, `${label} ${command.type}`).toMatchObject({
          error: { code: "conflict", message: "Opensteer manages this AI." },
        });
      }
    }
    const pendingRequests = await home.host.store.database
      .selectFrom("requests")
      .select("id")
      .where("status", "=", "pending")
      .execute();
    expect(pendingRequests).toEqual([]);
    await expectIncludedIntact();

    // A selected grant is told about its own access only, word for word the same for the included
    // account, the person's own, and one that does not exist.
    const answers = [];
    for (const harnessInstanceId of [
      included.id,
      ownPi.id,
      HarnessInstanceIdSchema.parse(createId("harnessInstance")),
    ]) {
      const denied = await home.call(selected.client, "opensteer_command", {
        command: { type: "harness.enabled.set", environmentId, harnessInstanceId, enabled: false },
      });
      expect(denied.isError).toBe(true);
      answers.push(denied.structuredContent);
    }
    expect(answers[0]).toMatchObject({ error: { code: "access_denied" } });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect((await home.host.store.getHarnessInstance(ownPi.id))?.enabled).toBe(true);
    await expectIncludedIntact();
  }, 60_000);

  it("leaves a person's own AI account untouched across button, RPC, and opensteer_command roads", async () => {
    const { home, environmentId, ownPi, expectIncludedIntact } = await setupIncludedFixture();
    const everything = await home.connect(everythingAgentGrant, "everything-own-account");

    // Button road: disable and re-enable own account.
    const off = await home.host.api["commands.dispatch"]({
      type: "harness.enabled.set",
      environmentId,
      harnessInstanceId: ownPi.id,
      enabled: false,
      idempotencyKey: randomUUID(),
    });
    expect(off.ok).toBe(true);
    expect((await home.host.store.getHarnessInstance(ownPi.id))?.enabled).toBe(false);

    const on = await home.host.api["commands.dispatch"]({
      type: "harness.enabled.set",
      environmentId,
      harnessInstanceId: ownPi.id,
      enabled: true,
      idempotencyKey: randomUUID(),
    });
    expect(on.ok).toBe(true);
    expect((await home.host.store.getHarnessInstance(ownPi.id))?.enabled).toBe(true);

    // Direct RPC road: rename, extraModels, and make-default on own Pi account beside included AI.
    await testRpcData(
      home.host.origin,
      "commands.dispatch",
      {
        type: "harness.rename",
        environmentId,
        harnessInstanceId: ownPi.id,
        name: "My Own Pi",
        idempotencyKey: randomUUID(),
      },
      { headers: home.host.ownerHeaders },
    );
    await testRpcData(
      home.host.origin,
      "commands.dispatch",
      {
        type: "harness.extraModels.set",
        environmentId,
        harnessInstanceId: ownPi.id,
        modelIds: ["claude-sonnet-5-5"],
        idempotencyKey: randomUUID(),
      },
      { headers: home.host.ownerHeaders },
    );
    await testRpcData(
      home.host.origin,
      "commands.dispatch",
      {
        type: "harness.default.set",
        environmentId,
        harnessInstanceId: ownPi.id,
        idempotencyKey: randomUUID(),
      },
      { headers: home.host.ownerHeaders },
    );
    const updatedOwn = await home.host.store.getHarnessInstance(ownPi.id);
    expect(updatedOwn?.isDefault).toBe(true);
    expect(updatedOwn?.name).toBe("My Own Pi");

    // opensteer_command road: agent can still disable the person's own account.
    const agentDisable = await home.call(everything.client, "opensteer_command", {
      command: {
        type: "harness.enabled.set",
        environmentId,
        harnessInstanceId: ownPi.id,
        enabled: false,
      },
    });
    expect(agentDisable.isError).not.toBe(true);
    expect((await home.host.store.getHarnessInstance(ownPi.id))?.enabled).toBe(false);
    await expectIncludedIntact();
  }, 60_000);
});
