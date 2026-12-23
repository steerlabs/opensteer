import { isComputerAppDefinition } from "@opensteer/integration-core";
import { createId } from "@opensteer/core";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { computerCallable } from "../devices/device-service.test-support.js";
import { expect, it, vi } from "vitest";
import { HostProviders, type HostProvidersOptions } from "./host-providers.js";

const owner = createId("user");
const computerId = createId("runner");
const pluginId = "app_11111111-1111-4111-8111-111111111111";
const transportId = "isv_22222222-2222-4222-8222-222222222222";
const context = { caller: "test-run", mode: "automatic" } as const;

it.each(["start", "launch", "attach"] as const)(
  "uses the same engine provider and tool call for %s placements",
  async (kind) => {
    const generation = {
      owner,
      pluginId,
      runnerId: computerId,
      version: 2,
      generation: 4,
      descriptor: { kind, transportId },
    };
    const placer = {
      installationId: pluginId,
      version: generation.version,
      computerId,
      generation: generation.generation,
      desiredState: "running",
      lastError: null,
    };
    const read = {
      installationId: pluginId,
      pluginId,
      version: generation.version,
      generation: generation.generation,
      name: "read",
      title: "Read",
      description: "Read a value",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object" },
      outputSchema: null,
      definitionNames: [],
    };
    const reply = {
      content: [
        { type: "text", text: "Report" },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        { type: "resource", resource: { uri: "fixture:///report", text: "Attached" } },
      ],
      structuredContent: { rows: 2 },
    };
    const call = vi.fn(async () => reply);
    const otherId = "srv_33333333-3333-4333-8333-333333333333";
    const other = { ...placer, installationId: otherId, computerId: "other" };
    let onlyOther = false;
    const inventory = vi.fn(async () => ({
      items: [
        {
          id: pluginId,
          name: "Runner report",
          namespace: "runner-report",
          version: 2,
          access: "all",
          sandbox: kind === "start",
          server: true,
          transportId,
          placement: onlyOther ? other : placer,
          installations: onlyOther ? [other] : kind === "start" ? [placer] : [placer, other],
        },
      ],
    }));
    const definitions = vi.fn();
    const providers = new HostProviders({
      store: {
        pausedDevicePlugins: async () => [],
        listDiscoveryInventory: async () => [],
        listCallableTools: async () => [],
      },
      devices: {
        withAvailability: async (entries: unknown) => entries,
        localDiscoveryFacts: () => ({}),
      },
      authority: { caller: () => ({ kind: "run", userId: owner, key: context.caller }) },
      plugins: { inventoryPage: inventory },
      serverStore: {
        tools: async () => [read, { ...read, installationId: otherId }],
        toolDefinitions: definitions,
      },
      servers: {
        generation: async (_owner: string, id: string) =>
          id === pluginId ? generation : { ...generation, installationId: id, runnerId: "other" },
        availability: async () => {},
        mcp: { call },
      },
    } as unknown as HostProvidersOptions);
    const [provider] = await providers.providers(context);
    expect(provider).toMatchObject({
      id: `app_server_${transportId}`,
      ...(kind === "start" ? { componentOf: pluginId, slug: "runner-report" } : {}),
      tools: [{ name: "read", readOnly: true }],
    });
    expect(inventory).toHaveBeenCalledOnce();
    expect(definitions).not.toHaveBeenCalled();
    await expect(
      providers.providerCall(
        {
          ...context,
          execution: "test-execution",
          plugin: provider!.id,
          tool: "read",
          input: {},
        },
        AbortSignal.timeout(5_000),
        async () => ({ action: "decline" }),
      ),
    ).resolves.toEqual({
      kind: "mcp",
      result: reply,
    });
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ server: generation, name: "read", effect: "read" }),
    );
    // A restart between reading the tools and finding the process cannot use the old catalogue.
    generation.generation++;
    await expect(
      providers.providerCall(
        { ...context, execution: "stale", plugin: provider!.id, tool: "read", input: {} },
        AbortSignal.timeout(5_000),
        async () => ({ action: "decline" }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(call).toHaveBeenCalledOnce();
    placer.generation = generation.generation;
    other.generation = generation.generation;
    read.generation = generation.generation;
    expect((await providers.providers(context))[0]?.version).toBe(provider!.version);
    read.annotations.readOnlyHint = false;
    expect((await providers.providers(context))[0]?.version).not.toBe(provider!.version);
    read.annotations.readOnlyHint = true;
    if (kind !== "start") {
      await providers.providerCall(
        {
          ...context,
          execution: "other",
          plugin: `app_server_${otherId}`,
          tool: "read",
          input: {},
        },
        AbortSignal.timeout(5000),
        async () => ({ action: "decline" }),
      );
      expect(call).toHaveBeenLastCalledWith(
        expect.objectContaining({
          server: expect.objectContaining({ installationId: otherId, runnerId: "other" }),
        }),
      );
      onlyOther = true;
      const moved = await providers.providers(context);
      expect(moved.map((p) => p.id)).toEqual([provider!.id]);
      expect(moved[0]!.version).not.toBe(provider!.version);
      await providers.providerCall(
        { ...context, execution: "sole", plugin: provider!.id, tool: "read", input: {} },
        AbortSignal.timeout(5000),
        async () => ({ action: "decline" }),
      );
      expect(call).toHaveBeenLastCalledWith(
        expect.objectContaining({
          server: expect.objectContaining({ installationId: otherId, runnerId: "other" }),
        }),
      );
    }
  },
);

it("returns an outcome_unknown blocker to sandbox code after an unconfirmed device-app write", async () => {
  const definition = deviceDefinitions.find(({ id }) => id === "apple-calendar")!;
  if (!isComputerAppDefinition(definition)) throw new Error("Expected a computer app");
  const callable = computerCallable("write", definition);
  const error = new OperationOutcomeUnknown("The computer did not confirm this write.");
  const write = vi.fn(async () => {
    throw error;
  });
  const readiness = {
    code: "READY",
    serverId: callable.server.id,
    connectionId: callable.grant.connectionId,
  };
  const providers = new HostProviders({
    store: {
      pausedDevicePlugins: async () => [],
      listDiscoveryInventory: async () => [
        {
          installation: callable.installation,
          servers: [callable.server],
          accounts: [{ connectionId: callable.grant.connectionId }],
          tools: [callable.tool],
          readiness: { servers: [readiness], tools: [{ toolId: callable.tool.id, readiness }] },
        },
      ],
      listCallableTools: async () => [callable],
    },
    devices: {
      withAvailability: async (entries: unknown) => entries,
      localDeviceAccessBlocked: async () => undefined,
      localDiscoveryFacts: () => ({
        connectionFor: async () => ({
          builtinOperations: definition.config.operations,
          deviceId: "dev_mac",
          runnerName: "Studio Mac",
          access: "read-write",
        }),
      }),
      callTool: write,
    },
    authority: {
      caller: () => ({
        kind: "run",
        userId: owner,
        key: context.caller,
        thread: { id: createId("thread") },
      }),
    },
    plugins: { inventoryPage: async () => ({ items: [] }) },
  } as unknown as HostProvidersOptions);
  const [provider] = await providers.providers(context);
  await expect(
    providers.providerCall(
      {
        ...context,
        execution: "test-execution",
        plugin: provider!.id,
        tool: callable.tool.name,
        input: {},
      },
      AbortSignal.timeout(5_000),
      async () => ({ action: "decline" }),
    ),
  ).resolves.toEqual({
    kind: "blocked",
    blocked: {
      code: "outcome_unknown",
      message: error.message,
      next: "Check current state before repeating the write.",
    },
  });
  expect(write).toHaveBeenCalledOnce();
});
