import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { opensteer_plugin_list } from "@opensteer/agent-tools/tools";
import { createId, DeviceIdSchema } from "@opensteer/core";
import { PluginStore, grantAsHeld } from "@opensteer/database";
import { agentToolFailureResult } from "@opensteer/agent-tools";
import { createIntegrationId } from "@opensteer/integration-core";
import { agentToolFailure } from "../agent-tool-failure.js";
import type { AgentCaller } from "../agent-caller.js";
import type { DeviceNeedAnswer } from "../../devices/device-need-ask.js";
import type { DeviceService } from "../../devices/device-service.js";
import type { PluginHostProvider } from "../../plugins/engine-protocol.js";
import { localNamespace } from "../../plugins/provider-names.js";
import { PluginToolHandlers } from "./plugins.js";

it("pages an agent's plugin list once over every entry while names change between pages", async () => {
  const ids = Array.from({ length: 30 }, () => `app_device_${randomUUID()}`);
  // A device's name, and so its slug, can change while an agent pages; its id cannot.
  let named = (index: number) => `Calendar ${String(index).padStart(2, "0")}`;
  const providers = (): PluginHostProvider[] =>
    ids.map((id, index) => ({
      id,
      name: named(index),
      slug: localNamespace(named(index).toLowerCase().replaceAll(" ", "-"), id),
      version: `dpl_${id}`,
      tools: [],
    }));
  const handlers = new PluginToolHandlers({
    service: { list: async () => [], installed: async () => [] },
    localProviders: { providers: async () => providers() },
    authority: {
      admit: () => ({ caller: "agent:test", mode: "automatic" }),
      listingGrant: async () => undefined,
    },
    settings: { settings: async () => [] },
    // Device data apps are not registry plugins: the registry's inventory holds none of them.
    owner: () => ({ agentInventory: async () => [] }),
  } as unknown as PluginToolHandlers["options"]);
  const caller = { kind: "run", userId: "usr_test", key: "run:test" } as unknown as AgentCaller;
  const list = (cursor?: string) =>
    handlers.list({ caller, input: cursor ? { cursor } : {}, operationKey: "list" });
  const first = await list();
  expect(first.cursor).not.toBeNull();
  named = (index) => `Calendar ${String(99 - index).padStart(2, "0")}`;
  const second = await list(first.cursor!);
  expect(second.cursor).toBeNull();
  const seen = [...first.local, ...second.local].map(({ id }) => id);
  expect(seen).toHaveLength(ids.length);
  expect(new Set(seen)).toEqual(new Set(ids));
});

const caller = { kind: "run", userId: "user_1" } as unknown as AgentCaller;

it("counts only server tools within the installed plugin rule and the agent's grant", async () => {
  const pluginId = "app_fixture";
  const transportId = "fixture";
  const grant = grantAsHeld(
    { scope: "selected", tasks: false, resources: [] },
    {
      devices: [],
      homes: [],
      resources: [],
      serverParts: [{ pluginId, transportId, access: "read", tools: ["list", "update", "other"] }],
    },
  );
  const handlers = new PluginToolHandlers({
    authority: { admit: () => ({}), listingGrant: async () => grant },
    settings: {
      settings: async () => [
        {
          pluginId,
          decision: "allow",
          tools: { kind: "selected", names: ["list", "update", "extra"] },
          accountRules: [],
          linkedAccounts: [],
        },
      ],
    },
    owner: () => ({ agentInventory: async () => [] }),
    localProviders: {
      providers: async () => [
        {
          id: `app_server_${transportId}`,
          name: "Fixture",
          slug: "fixture",
          version: "dpl_fixture",
          tools: ["list", "update", "extra", "other"].map((name) => ({
            name,
            readOnly: name !== "update",
          })),
        },
      ],
    },
  } as unknown as PluginToolHandlers["options"]);
  const result = await handlers.list({ caller, input: {}, operationKey: "list" });
  expect(result.local).toMatchObject([{ toolCount: 1, readOnlyToolCount: 1, access: "read-only" }]);
});

it("reads exactly the editable account selection and limits each visible link to the caller", async () => {
  const versions = vi.spyOn(PluginStore.prototype, "versionSummaries").mockResolvedValue([]);
  const pluginId = "mail";
  const limits = [
    { accountId: "acc_work", access: "read-write" },
    { accountId: "acc_personal", access: "read" },
  ];
  const grant = {
    scope: "selected",
    tasks: false,
    resources: [
      {
        kind: "plugin",
        target: { kind: "installed", pluginId },
        access: "read-write",
        accounts: [{ accountId: "acc_work", access: "read" }],
      },
    ],
  };
  const list = async (selected: boolean, accounts?: typeof limits, discoverId?: string) => {
    const handlers = new PluginToolHandlers({
      store: { database: {} },
      owner: () => ({
        agentInventory: async () => [
          { id: pluginId, name: "Mail", namespace: "mail", sandbox: true },
        ],
      }),
      settings: {
        settings: async () => [
          {
            pluginId,
            access: "all",
            accountAccess: accounts,
            decision: "allow",
            tools: { kind: "all" },
            linkedAccounts: accounts?.map((row) => row.accountId) ?? [],
            askUnlisted: !!accounts,
            accountRules:
              accounts?.map((row) => ({
                accountId: row.accountId,
                decision: "allow",
                tools: { kind: row.access === "read" ? "readOnly" : "all" },
              })) ?? [],
          },
        ],
      },
      authority: { admit: () => ({}), listingGrant: async () => (selected ? grant : undefined) },
      service: {
        installedIfReady: async () => [
          {
            plugin: {
              id: pluginId,
              name: "Mail",
              slug: "mail",
              activeVersion: 1,
              requirements: { accounts: { mail: { scope: "user", provider: "mail" } } },
            },
            readiness: { mail: { state: "usable" } },
            links: limits.map(({ accountId }) => ({
              account: accountId,
              scope: "user",
              requirement: "mail",
              current: true,
            })),
          },
        ],
      },
    } as unknown as PluginToolHandlers["options"]);
    const page = await handlers.list({
      caller,
      input: discoverId ? {} : { pluginId },
      ...(discoverId ? { discoveryInput: { id: discoverId } } : {}),
      operationKey: "list",
    });
    return opensteer_plugin_list.output.parse(page).plugins[0]!;
  };
  try {
    expect(await list(false)).toMatchObject({ accountAccess: null });
    expect(await list(false, [])).toMatchObject({ accountAccess: [], links: [] });
    for (const access of ["read", "read-write"]) {
      const selection = [
        { accountId: "acc_work", access: "read" },
        { accountId: "acc_personal", access },
      ];
      expect(await list(false, selection)).toMatchObject({
        accountAccess: [...selection].reverse(),
        links: [
          { account: "acc_work", access: "read" },
          { account: "acc_personal", access },
        ],
      });
    }
    expect(await list(false, limits, "tools.mail")).toHaveProperty("accountAccess");
    expect(await list(false, limits, "tools.other")).not.toHaveProperty("accountAccess");
    expect(await list(true, limits, "tools.mail")).not.toHaveProperty("accountAccess");
    const limited = await list(true, limits);
    expect(limited).not.toHaveProperty("accountAccess");
    expect(limited).toMatchObject({
      links: [{ scope: "user", requirement: "mail", access: "read" }],
    });
    expect(JSON.stringify(limited)).not.toContain("acc_work");
    expect(JSON.stringify(limited)).not.toContain("acc_personal");
    grant.resources[0]!.accounts[0]!.access = "read-write";
    const writable = await list(true, limits);
    expect(writable).toMatchObject({ links: [{ account: "acc_work", access: "read-write" }] });
    expect(JSON.stringify(writable)).not.toContain("acc_personal");
  } finally {
    versions.mockRestore();
  }
});

function catalogTool(
  page: { items: unknown[]; cursor: string | null; feed: { status: string } },
  defaultCatalog?: PluginToolHandlers["options"]["defaultCatalog"],
  selected = false,
) {
  const service = { catalogList: vi.fn(async () => page) };
  const handlers = new PluginToolHandlers({
    service,
    authority: {
      admit: () => ({ caller: "run", mode: "automatic" }),
      listingGrant: async () =>
        selected ? { scope: "selected", tasks: true, resources: [] } : undefined,
      scoped: (_caller: unknown, work: () => unknown) => work(),
    },
    ...(defaultCatalog ? { defaultCatalog } : {}),
  } as unknown as PluginToolHandlers["options"]).handlers();
  return (cursor?: string) =>
    handlers.opensteer_plugin_catalog!({
      caller,
      input: { search: "mail", ...(cursor ? { cursor } : {}) },
      operationKey: "k",
    });
}

describe("opensteer_plugin_catalog", () => {
  it("lists what the feed lists", async () => {
    const read = catalogTool({
      items: [
        {
          id: "mail",
          name: "Mail",
          description: "Send mail\nand more",
          auth: [{ method: "key", kind: "secrets", label: "API key" }],
        },
      ],
      cursor: null,
      feed: { status: "listed" },
    });
    expect(await read()).toEqual({
      items: [{ id: "mail", name: "Mail", description: "Send mail", accounts: ["API key"] }],
      cursor: null,
    });
  });

  it("lists a default the person removed first, on the first page, even when the feed can't be read", async () => {
    const shipped = {
      key: "mail",
      name: "Mail",
      description: "Mail for your Home",
      catalogId: "default:mail",
      files: [],
      digest: "0".repeat(64),
    };
    const defaultCatalog = vi.fn(async () => [shipped]);
    const listed = {
      id: "default:mail",
      name: "Mail",
      description: "Mail for your Home",
      accounts: [],
      accountsKnown: false,
    };
    const listedFeed = catalogTool(
      { items: [], cursor: null, feed: { status: "listed" } },
      defaultCatalog,
    );
    const sharedFeed = catalogTool(
      {
        items: [{ id: "mail", name: "Mail", description: "Public", auth: [] }],
        cursor: null,
        feed: { status: "listed" },
      },
      defaultCatalog,
      true,
    );
    expect(await sharedFeed()).toEqual({
      items: [{ id: "mail", name: "Mail", description: "Public", accounts: [] }],
      cursor: null,
    });
    expect(defaultCatalog).not.toHaveBeenCalled();
    expect(await listedFeed()).toEqual({ items: [listed], cursor: null });
    expect(await listedFeed("next")).toEqual({ items: [], cursor: null });
    const unread = catalogTool(
      { items: [], cursor: null, feed: { status: "unavailable" } },
      defaultCatalog,
    );
    expect(await unread()).toEqual({
      items: [listed],
      cursor: null,
      next: expect.stringContaining("Only built-in"),
    });
    await expect(unread("next")).rejects.toThrow();
    expect(defaultCatalog.mock.calls).toEqual([
      ["user_1", "mail"],
      ["user_1", "mail"],
    ]);
  });

  it("refuses with a typed reason to retry when the feed can't be read, never an empty list", async () => {
    for (const status of ["unavailable", "off"]) {
      const read = catalogTool({ items: [], cursor: null, feed: { status } });
      const error = await read().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      const result = agentToolFailureResult(agentToolFailure(error, "read"));
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toEqual({
        code: "catalog_unavailable",
        message: "The plugin catalog can't be reached right now.",
        next: "Installed plugins still work. A later call may list the catalog.",
      });
    }
  });
});

it("names discover, never a lookup it lacks, when a connection omits the namespace", async () => {
  const handlers = new PluginToolHandlers({
    agentWork: () => ({}),
    authority: {
      admit: () => ({ caller: "agent:test", mode: "automatic" }),
      scoped: (_caller: unknown, work: () => unknown) => work(),
    },
  } as unknown as PluginToolHandlers["options"]).handlers();
  const connection = {
    kind: "connection",
    userId: "usr_test",
    key: "connection:test",
    connectionId: "test",
    grant: { scope: "everything" },
    grantRevision: 1,
    accessMode: "full-access",
  } as unknown as AgentCaller;
  const refusal = await handlers.plugin_execute!({
    caller: connection,
    input: { code: "return 1" },
    operationKey: "no-namespace",
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({
    code: "bad_request",
    message: "Supply the one plugin namespace from discover.",
  });
  const shown = agentToolFailureResult(agentToolFailure(refusal, "write", undefined, true), {
    tools: new Set(["discover", "plugin_call", "plugin_execute", "plugin_resume"]),
  });
  expect(shown.structuredContent.error.message).toBe(
    "Supply the one plugin namespace from discover.",
  );
});

describe("plugin_call's reason for a tool that is there but cannot run", () => {
  // A local provider with a write tool "x%" (the engine's path `x%25`) and a read tool "x%25"
  // (its path `x%2525`), both blocked, each for its own reason.
  const provider = `app_server_isv_${randomUUID()}`;
  const namespace = localNamespace("tools-server", provider);
  const write = {
    code: "unavailable",
    message: "The write cannot run now.",
    next: "Continue other work.",
  };
  const read = { code: "unavailable", message: "The read cannot run now.", next: "Continue." };
  const listed: PluginHostProvider = {
    id: provider,
    name: "Tools server",
    slug: "tools-server",
    version: `srv_${provider}`,
    tools: [
      { name: "x%", description: "Write", inputSchema: {}, readOnly: false },
      { name: "x%25", description: "Read", inputSchema: {}, readOnly: true },
    ] as never,
    toolBlockers: { "x%": write, "x%25": read },
  };
  /** A path in the bracket form the engine also takes: `tools["ns"]["tool"]`. */
  const bracket = (segment: string) =>
    `tools[${JSON.stringify(namespace)}][${JSON.stringify(segment)}]`;
  /** The engine's own answer for each path: the tool its parser and escaping name, or none. */
  const engine: Record<string, { name: string; readOnly: boolean; blocked: typeof read } | null> = {
    [`tools.${namespace}.x%25`]: { name: "x%", readOnly: false, blocked: write },
    [bracket("x%25")]: { name: "x%", readOnly: false, blocked: write },
    [`tools.${namespace}.x%2525`]: { name: "x%25", readOnly: true, blocked: read },
  };
  const call = async (access: "read" | "read-write", path: string, withheld = false) => {
    const handlers = new PluginToolHandlers({
      service: {
        list: async () => [],
        resolveTools: async ({ paths }: { paths: string[] }) =>
          paths.map((each) => {
            const found = engine[each];
            // `withheld`: the engine leaves a blocked tool out, as it did before it said why.
            return found && !withheld
              ? { plugin: provider, version: listed.version, ...found, name: listed.name }
              : null;
          }),
      },
      localProviders: { providers: async () => [listed] },
      agentWork: () => ({}),
      authority: {
        admit: () => ({ caller: "connection", mode: "automatic" }),
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
      settings: { settings: async () => [] },
    } as unknown as PluginToolHandlers["options"]).handlers();
    const caller = {
      kind: "connection",
      userId: "usr_test",
      connectionId: "agc_test",
      grant: grantAsHeld(
        { scope: "selected", tasks: false, resources: [] },
        {
          devices: [],
          homes: [],
          resources: [],
          serverParts: [
            {
              pluginId: "plugin-fixture",
              transportId: provider.slice("app_server_".length),
              access,
            },
          ],
        },
      ),
    } as unknown as AgentCaller;
    return handlers.plugin_call!({
      caller,
      input: { calls: { path, input: {} } },
      operationKey: "k",
    } as never).then(
      () => "ran",
      (error: unknown) =>
        JSON.stringify(agentToolFailureResult(agentToolFailure(error, "read", undefined, true))),
    );
  };
  const absent = (access: "read" | "read-write") => call(access, `tools.${namespace}.nothing`);

  it("never tells a read grant the reason of a write the engine names by the same path", async () => {
    // The engine reads `x%25` as the write tool "x%"; a read grant does not hold it. No second
    // reading of the path finds the read tool "x%25" there instead.
    for (const path of [`tools.${namespace}.x%25`, bracket("x%25")])
      for (const withheld of [false, true])
        expect(await call("read", path, withheld)).toBe(await absent("read"));
  });

  it("tells the reason of the tool the engine names, in its own escaping", async () => {
    expect(await call("read-write", `tools.${namespace}.x%25`)).toContain(write.message);
    expect(await call("read", `tools.${namespace}.x%2525`)).toContain(read.message);
  });
});

describe("plugin_call to a device app whose Mac keeps its permission off", () => {
  const deviceId = DeviceIdSchema.parse(createId("runner"));
  const requestId = createId("request");
  const reads = createIntegrationId("connection");
  const other = createIntegrationId("connection");
  const off = { code: "permission_required", message: "Messages is off on Studio Mac.", next: "" };
  type Off = Awaited<ReturnType<DeviceService["appPermissionOff"]>>;

  /** Each path names its app's connection and whether it reads; every call is blocked as listed. */
  async function call(input: {
    readonly calls: readonly { id: string; tool: string; readOnly: boolean }[];
    readonly observe?: (spies: {
      appPermissionOff: unknown;
      refused: unknown;
      ask: unknown;
      execute: unknown;
    }) => void;
    readonly permissions?: (call: { operation: string; effect: "read" | "write" }) => Off;
    readonly answers?: readonly Pick<DeviceNeedAnswer, "status" | "text">[];
    readonly caller?: AgentCaller;
  }) {
    const entries = input.calls.map(({ id, tool, readOnly }) => ({
      plugin: `app_device_${id}`,
      version: "dpl_1",
      name: "Messages",
      tool,
      readOnly,
      blocked: off,
    }));
    const appPermissionOff = vi.fn(
      async (asked: { operation: string; effect: "read" | "write" }): Promise<Off> =>
        input.permissions
          ? input.permissions(asked)
          : { machineId: deviceId, permission: "messages", also: ["messages", "contacts"] },
    );
    const refused = vi.fn(async (refusal: object) => refusal as never);
    const answers = [...(input.answers ?? [])];
    const ask = vi.fn(async () => {
      return {
        requestId,
        replayed: false,
        ...(answers.shift() ?? { status: "ready" as const, text: "Studio Mac is ready." }),
      };
    });
    const execute = vi.fn(async () => ({ status: "completed", result: "Three messages" }));
    // The person has no rule of their own for this app, so access itself asks nothing.
    const noRule: object = new Proxy(
      {},
      { get: (_, name) => (name === "executeTakeFirst" ? async () => undefined : () => noRule) },
    );
    const handlers = new PluginToolHandlers({
      access: () => ({ database: noRule }),
      service: {
        list: async () => [],
        resolveTools: async () => entries,
      },
      authority: {
        admit: () => ({ caller: "personal", mode: "automatic" }),
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
      settings: { settings: async () => [] },
      executions: { execute },
      devices: { appPermissionOff },
      needAsk: { refused, ask },
    } as unknown as PluginToolHandlers["options"]).handlers();
    input.observe?.({ appPermissionOff, refused, ask, execute });
    const result = await handlers.plugin_call!({
      caller: input.caller ?? caller,
      input: {
        calls: entries.map(({ tool }) => ({ path: `tools.messages.${tool}`, input: {} })),
        reason: "Find the address",
      },
      operationKey: "read-messages",
    } as never);
    return { appPermissionOff, refused, ask, execute, result };
  }
  const read = { id: reads, tool: "query_messages", readOnly: true };
  const write = { id: reads, tool: "send_message", readOnly: false };

  it("asks before the call runs, and runs it once when it is on", async () => {
    const { appPermissionOff, ask, execute, refused, result } = await call({ calls: [read] });
    expect(appPermissionOff).toHaveBeenCalledExactlyOnceWith({
      ownerUserId: "user_1",
      connectionId: reads,
      operation: "query_messages",
      effect: "read",
    });
    expect(refused).toHaveBeenCalledExactlyOnceWith({
      code: "permission_required",
      machineId: deviceId,
      permission: "messages",
      also: ["messages", "contacts"],
    });
    expect(ask).toHaveBeenCalledExactlyOnceWith(
      caller,
      expect.anything(),
      expect.objectContaining({ tool: "plugin_call", reason: "Find the address" }),
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toEqual({ status: "completed", result: "Three messages" });
  });

  it("asks for what each call does: a read never for what only a change needs", async () => {
    const { appPermissionOff } = await call({ calls: [read, write] });
    expect(
      appPermissionOff.mock.calls.map(([{ operation, effect }]) => [operation, effect]),
    ).toEqual([
      ["query_messages", "read"],
      ["send_message", "write"],
    ]);
  });

  it("asks once for calls that lack the same thing, and again only for another device's", async () => {
    let on = false;
    const same = await call({
      calls: [read, { ...read, tool: "list_threads" }],
      permissions: () => {
        if (on) return null;
        on = true;
        return { machineId: deviceId, permission: "messages", also: [] };
      },
    });
    expect(same.ask).toHaveBeenCalledOnce();
    expect(same.execute).toHaveBeenCalledOnce();

    const two = await call({ calls: [read, { ...read, id: other }] });
    expect(two.ask).toHaveBeenCalledTimes(2);
    expect(two.execute).toHaveBeenCalledOnce();
  });

  it.each([
    ["pending", "pending"],
    ["declined", "declined"],
    ["ended", "cancelled"],
  ] as const)("runs nothing while the Request is %s", async (status, told) => {
    const text = `Request ${requestId} is ${status}.`;
    const { ask, execute, result } = await call({
      calls: [read, { ...read, id: other }],
      answers: [{ status, text }],
    });
    expect(result).toEqual({
      requestId,
      status: told,
      phase: "access",
      replayed: false,
      next: "No plugin calls ran. " + text,
    });
    expect(ask).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it("asks nothing for an app outside the grant the task works under", async () => {
    const observe = vi.fn();
    await expect(
      call({
        calls: [read],
        observe,
        caller: {
          ...caller,
          agentConnection: { grant: { scope: "selected", tasks: true, resources: [] } },
        } as unknown as AgentCaller,
      }),
    ).rejects.toMatchObject({ reason: "target-unavailable" });
    expect(observe).toHaveBeenCalledOnce();
    const { appPermissionOff, refused, ask, execute } = observe.mock.calls[0]![0];
    for (const spy of [appPermissionOff, refused, ask, execute]) expect(spy).not.toHaveBeenCalled();
  });

  it("opens nothing when no permission stands in the way any more", async () => {
    const { ask, execute } = await call({ calls: [read], permissions: () => null });
    expect(ask).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });
});

describe("connected plugin shape errors before grant lookup", () => {
  const connectionWith = (pluginId: string) =>
    ({
      kind: "connection",
      userId: "usr_test",
      key: `connection:${pluginId}`,
      connectionId: `agc_${pluginId}`,
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
        ],
      },
      grantRevision: 1,
      accessMode: "full-access",
    }) as unknown as AgentCaller;

  it("refuses oversized plugin_call and plugin_execute payloads before looking up tools or providers", async () => {
    const resolveTools = vi.fn(async () => []);
    const list = vi.fn(async () => []);
    const providers = vi.fn(async () => []);
    const handlers = new PluginToolHandlers({
      service: { list, resolveTools },
      localProviders: { providers },
      agentWork: () => ({}),
      authority: {
        admit: () => ({ caller: "connection", mode: "automatic" }),
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
      settings: { settings: async () => [] },
    } as unknown as PluginToolHandlers["options"]).handlers();
    const caller = connectionWith("plg_absent");
    const big = "a".repeat(25_000);
    for (const calls of [
      { path: "tools.alpha.read", input: { big } },
      [{ path: "tools.alpha.read", input: { big } }],
    ]) {
      const error = await handlers.plugin_call!({
        caller,
        input: { calls },
        operationKey: "k",
      } as never).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(
        agentToolFailureResult(agentToolFailure(error, "write", undefined, true)),
      ).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "invalid_input" } },
      });
    }
    const execError = await handlers.plugin_execute!({
      caller,
      input: { namespace: "tools.alpha", code: `return "${big}";` },
      operationKey: "k",
    } as never).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(
      agentToolFailureResult(agentToolFailure(execError, "write", undefined, true)),
    ).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "invalid_input" } },
    });
    expect(resolveTools).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(providers).not.toHaveBeenCalled();
  });

  it("refuses a plugin_call array naming two different plugins before resolving tools", async () => {
    const resolveTools = vi.fn(async () => []);
    const handlers = new PluginToolHandlers({
      service: { list: async () => [], resolveTools },
      localProviders: { providers: async () => [] },
      agentWork: () => ({}),
      authority: {
        admit: () => ({ caller: "connection", mode: "automatic" }),
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
      settings: { settings: async () => [] },
    } as unknown as PluginToolHandlers["options"]).handlers();
    const caller = connectionWith("plg_only_one");
    const error = await handlers.plugin_call!({
      caller,
      input: {
        calls: [
          { path: 'tools["local-alpha-11111111"].read', input: {} },
          { path: 'tools["local-beta-22222222"]["write"]', input: {} },
        ],
      },
      operationKey: "k",
    } as never).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(agentToolFailureResult(agentToolFailure(error, "write", undefined, true))).toMatchObject(
      {
        isError: true,
        structuredContent: {
          error: { code: "invalid_input", message: "Call one plugin per operation." },
        },
      },
    );
    expect(resolveTools).not.toHaveBeenCalled();
  });

  it("refuses malformed bracket/tool paths with invalid_input before resolving tools, identically for holder and non-holder", async () => {
    const resolveTools = vi.fn(async () => []);
    const handlers = new PluginToolHandlers({
      service: { list: async () => [], resolveTools },
      localProviders: { providers: async () => [] },
      agentWork: () => ({}),
      authority: {
        admit: () => ({ caller: "connection", mode: "automatic" }),
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
      settings: { settings: async () => [] },
    } as unknown as PluginToolHandlers["options"]).handlers();
    const holder = connectionWith("plg_fixture");
    const other = connectionWith("plg_other");
    for (const path of [
      'tools["fixture"]["line\nbreak"]',
      'tools["fixture"]["tab\there"]',
      'tools["fixture"]["unclosed',
      "tools.fixture..read",
    ]) {
      for (const calls of [{ path, input: {} }, [{ path, input: {} }]]) {
        const callFor = async (caller: AgentCaller) => {
          const error = await handlers.plugin_call!({
            caller,
            input: { calls },
            operationKey: "k",
          } as never).then(
            () => undefined,
            (caught: unknown) => caught,
          );
          return agentToolFailureResult(agentToolFailure(error, "write", undefined, true));
        };
        const held = await callFor(holder);
        const unheld = await callFor(other);
        expect(held, path).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "invalid_input" } },
        });
        expect(unheld, path).toEqual(held);
      }
    }
    expect(resolveTools).not.toHaveBeenCalled();
  });
});
