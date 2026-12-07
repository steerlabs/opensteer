import { createId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { HostProviders, type HostProvidersOptions } from "./host-providers.js";

const owner = createId("user");
const computerId = createId("runner");
const pluginId = "app_11111111-1111-4111-8111-111111111111";
const transportId = "srv_22222222-2222-4222-8222-222222222222";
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
      computerId,
      generation: generation.generation,
      desiredState: "running",
      lastError: null,
    };
    const read = {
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
    const inventory = vi.fn(async () => ({
      items: [
        {
          id: pluginId,
          name: "Runner report",
          namespace: "runner-report",
          version: 2,
          access: "all",
          sandbox: true,
          server: true,
          transportId,
          placement: placer,
        },
      ],
    }));
    const definitions = vi.fn();
    const providers = new HostProviders({
      store: { listDiscoveryInventory: async () => [], listCallableTools: async () => [] },
      devices: {
        withAvailability: async (entries: unknown) => entries,
        localDiscoveryFacts: () => ({}),
      },
      authority: { caller: () => ({ kind: "run", userId: owner, key: context.caller }) },
      plugins: { inventoryPage: inventory },
      serverStore: { tools: async () => [read], toolDefinitions: definitions },
      servers: { generation: async () => generation, availability: async () => {}, mcp: { call } },
    } as unknown as HostProvidersOptions);
    const [provider] = await providers.providers(context);
    expect(provider).toMatchObject({
      id: `app_server_${transportId}`,
      componentOf: pluginId,
      slug: "runner-report",
      tools: [{ name: "read", readOnly: true }],
    });
    expect(inventory).toHaveBeenCalledOnce();
    expect(definitions).not.toHaveBeenCalled();
    await expect(
      providers.call(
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
  },
);
