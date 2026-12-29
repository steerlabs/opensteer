import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createId, type AgentGrantResource } from "@opensteer/core";
import { opensteer_plugin_list } from "@opensteer/agent-tools/tools";
import { PluginStore, grantAsHeld } from "@opensteer/database";
import { agentToolFailureResult } from "@opensteer/agent-tools";
import { agentToolFailure } from "../agent-tool-failure.js";
import type { AgentCaller, ConnectionCaller } from "../agent-caller.js";
import type { PluginHostProvider } from "../../plugins/engine-protocol.js";
import { localNamespace } from "../../plugins/provider-names.js";
import { callTurnsOn, pluginAsksFirst } from "../../plugins/plugin-decision.js";
import { pluginListedOnceAllowed } from "../../plugins/target-blocked.js";
import { devicePolicy } from "../device-things.test-support.js";
import { discoverHandler } from "./discover.js";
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

it.each([
  ["the person's own task", false, "run"],
  ["a connected agent's task", true, "run"],
  ["a connected agent", true, "connection"],
] as const)("lists what the person allows or asks about first to %s", async (_, granted, kind) => {
  const versions = vi.spyOn(PluginStore.prototype, "versionSummaries").mockResolvedValue([]);
  const rules = { Allowed: "allow", Asking: "ask", Refused: "refuse", Outside: "allow" } as const;
  type Name = keyof typeof rules;
  const names = Object.keys(rules) as Name[];
  // Each once as a sandbox, by the plugin's own rule, and once as an app on a Mac, by the rule there.
  const id = (name: Name, place: "cloud" | "mac") => `app_${place}_${name.toLowerCase()}`;
  const inGrant = names.filter((name) => name !== "Outside");
  const grant = grantAsHeld(
    {
      scope: "selected",
      tasks: true,
      resources: inGrant.flatMap((name) =>
        (["cloud", "mac"] as const).map((place) => ({
          kind: "plugin" as const,
          target: { kind: "installed" as const, pluginId: id(name, place) },
          access: "read-write" as const,
        })),
      ),
    },
    {
      devices: [],
      homes: [],
      resources: [],
      serverParts: inGrant.map((name) => ({
        pluginId: id(name, "mac"),
        transportId: id(name, "mac"),
        access: "read-write",
      })),
    },
  );
  const alias = (name: Name) => `app_server_${id(name, "mac")}`;
  const handlers = new PluginToolHandlers({
    store: { database: {} },
    service: { installedIfReady: async () => [] },
    authority: { admit: () => ({}), listingGrant: async () => (granted ? grant : undefined) },
    settings: {
      settings: async () =>
        names.map((name) => ({
          pluginId: id(name, "cloud"),
          decision: rules[name],
          tools: { kind: "all" },
          accountRules: [],
        })),
    },
    owner: () => ({
      agentInventory: async (_owner: string, visible: (id: string) => boolean) =>
        names
          .flatMap((name) => [
            {
              id: id(name, "cloud"),
              name: `Cloud ${name}`,
              namespace: `cloud-${name}`,
              sandbox: true,
            },
            {
              id: id(name, "mac"),
              name: `Mac ${name}`,
              namespace: null,
              sandbox: false,
              version: 1,
              provider: alias(name),
              providers: [
                {
                  alias: alias(name),
                  installation: {
                    accessPolicy: devicePolicy("allow"),
                    accessRule: rules[name],
                    accessLevel: null,
                    accessTools: null,
                  },
                },
              ],
              server: {
                kind: "app",
                multiple: true,
                installations: [
                  {
                    deviceId: "dev_studio",
                    name: "Studio Mac",
                    providerId: alias(name),
                    state: "running",
                    desiredState: "running",
                    lastError: null,
                    version: 1,
                  },
                ],
              },
            },
          ])
          .filter((row) => visible(row.id)),
    }),
    localProviders: {
      // As the Host gives them: what was refused, or is outside the grant, is not among them.
      providers: async () =>
        names
          .filter((name) => name !== "Refused" && (!granted || name !== "Outside"))
          .map((name) => ({
            id: alias(name),
            name: `Mac ${name}`,
            slug: `mac-${name}`,
            version: "dpl_fixture",
            tools: [
              { name: "list", readOnly: true },
              { name: "create", readOnly: false },
            ],
          })),
    },
  } as unknown as PluginToolHandlers["options"]);
  try {
    const caller = { kind, userId: "user_1" } as unknown as AgentCaller;
    const page = await handlers.list({ caller, input: {}, operationKey: "list" });
    const { local, plugins } = opensteer_plugin_list.output.parse(page);
    expect(local).toEqual([]);
    expect(plugins.map(({ name }) => name).sort()).toEqual(
      ["Cloud", "Mac"].flatMap((place) => [
        `${place} Allowed`,
        `${place} Asking`,
        ...(granted ? [] : [`${place} Outside`]),
      ]),
    );
    for (const plugin of plugins) {
      expect(plugin.access, plugin.name).toBe("all");
      // The same words plugin_search has, and nothing on what may simply be used.
      expect(plugin.blocked, plugin.name).toEqual(
        plugin.name.endsWith("Asking") ? pluginAsksFirst : undefined,
      );
      if (plugin.name.startsWith("Mac"))
        expect(plugin).toMatchObject({ status: "active", toolCount: 2 });
    }
  } finally {
    versions.mockRestore();
  }
});

describe("a plugin on several computers", () => {
  const pluginId = "app_calendar";
  const needs = {
    code: "permission_required",
    message: "Calendar is off in macOS on Office.",
    next: "Tell the person to allow it for Calendar on that Mac, then try again.",
  };
  const names = ["Studio", "Office", "Attic", "Hidden"] as const;
  type Mac = (typeof names)[number];
  // What the person chose on each Mac, and what an agent in another app is given there.
  const macs: Record<
    Mac,
    { given: "read" | "read-write"; level?: "read"; rule?: "ask"; needs?: typeof needs }
  > = {
    Studio: { given: "read-write" },
    Office: { given: "read-write", level: "read", needs },
    Attic: { given: "read", rule: "ask" },
    Hidden: { given: "read" },
  };
  const deviceIds = Object.fromEntries(names.map((name) => [name, createId("device")])) as Record<
    Mac,
    ReturnType<typeof createId<"device">>
  >;
  const slug = (name: Mac) => `calendar-on-${name.toLowerCase()}`;
  const alias = (name: Mac) => `app_server_${name}`;
  const path = (name: Mac) => `tools["${slug(name)}"]`;

  /** What is listed to the person's own task, or to an agent that is given these Macs' copies. */
  function agent(on: readonly Mac[], given?: readonly Mac[]) {
    const reached = given ?? on;
    const grant =
      given &&
      grantAsHeld(
        {
          scope: "selected",
          tasks: false,
          resources: given.map((name): AgentGrantResource => ({
            kind: "plugin",
            target: { kind: "installed", pluginId, deviceId: deviceIds[name] },
            access: macs[name].given,
          })),
        },
        {
          devices: [],
          homes: [],
          resources: [],
          serverParts: on.map((name) => ({
            pluginId,
            installationId: name,
            transportId: name,
            deviceId: deviceIds[name],
          })),
        },
      );
    const row = {
      id: pluginId,
      name: "Calendar",
      namespace: null,
      sandbox: false,
      version: 1,
      hasPage: false,
      provider: alias(on[0]!),
      providers: on.map((name) => ({
        alias: alias(name),
        installation: {
          deviceId: deviceIds[name],
          accessPolicy: devicePolicy("allow"),
          accessRule: macs[name].rule ?? "allow",
          accessLevel: macs[name].level ?? null,
          accessTools: null,
        },
      })),
      server: {
        kind: "app",
        multiple: true,
        installations: on.map((name) => ({
          deviceId: deviceIds[name],
          name,
          providerId: alias(name),
          state: "running",
          desiredState: "running",
          lastError: null,
          version: 1,
        })),
      },
    };
    const handlers = new PluginToolHandlers({
      store: { database: {} },
      service: { state: () => ({ status: "ready" }) },
      authority: { admit: () => ({}), listingGrant: async () => grant },
      settings: {
        settings: async () => [
          { pluginId, decision: "allow", tools: { kind: "all" }, accountRules: [] },
        ],
      },
      owner: () => ({
        agentInventory: async (_owner: string, visible: (id: string) => boolean) =>
          [row].filter(
            ({ id, providers }) => visible(id) || providers.some((place) => visible(place.alias)),
          ),
      }),
      localProviders: {
        // As the Host gives them: a copy outside the grant is not among them.
        providers: async () =>
          reached.map((name) => ({
            id: alias(name),
            name: on.length > 1 ? `Calendar on ${name}` : "Calendar",
            slug: slug(name),
            version: "dpl_fixture",
            tools: [{ name: "list_events", readOnly: true }],
            ...(macs[name].needs ? { needs: macs[name].needs } : {}),
          })),
      },
    } as unknown as PluginToolHandlers["options"]);
    const discover = discoverHandler(
      {
        opensteer_plugin_list: (call) => handlers.list(call),
        plugin_search: async () => ({ items: [], namespaces: [], remaining: 0, next: null }),
      },
      { tabs: { project: async () => ({ tabs: [], layout: { revision: 0, items: [] } }) } },
    );
    const connectionId = createId("agentConnection");
    const connected: ConnectionCaller = {
      kind: "connection",
      connectionId,
      key: `connection:${connectionId}`,
      userId: createId("user"),
      accessMode: "full-access",
      grantRevision: 1,
      grant: grant ?? { scope: "everything" },
    };
    return {
      list: async (input: { pluginId?: string } = {}) =>
        opensteer_plugin_list.output.parse(
          await handlers.list({ caller, input, operationKey: "list" }),
        ),
      discover: (input: { id?: string } = {}) =>
        discover({ caller: connected, input, operationKey: "discover" }),
    };
  }

  beforeEach(() => {
    const versions = vi.spyOn(PluginStore.prototype, "versionSummaries").mockResolvedValue([]);
    return () => versions.mockRestore();
  });

  it("gives the person's own task each copy with its path, its access and what keeps it", async () => {
    const own = agent(names);
    for (const input of [{}, { pluginId }]) {
      const { local, plugins } = await own.list(input);
      expect(local).toEqual([]);
      expect(plugins).toHaveLength(1);
      // Nothing of one copy is said of the plugin.
      expect(plugins[0]).toMatchObject({ name: "Calendar", slug: null, status: "active" });
      expect(plugins[0]).not.toHaveProperty("blocked");
      const copy = (name: Mac, more: object) =>
        expect.objectContaining({ name, deviceId: deviceIds[name], slug: slug(name), ...more });
      const { installations } = plugins[0]!.server!;
      expect(installations).toEqual([
        copy("Studio", { access: "all" }),
        copy("Office", { access: "read-only", blocked: needs }),
        copy("Attic", { access: "all", blocked: pluginAsksFirst }),
        copy("Hidden", { access: "all" }),
      ]);
      for (const at of [0, 3]) expect(installations[at]).not.toHaveProperty("blocked");
    }
  });

  it("gives a connected agent an item for each copy it holds, and no trace of another", async () => {
    const connected = agent(names, ["Studio", "Office", "Attic"]);
    const item = (name: Mac, more: object) => ({
      id: path(name),
      kind: "plugin",
      name: "Calendar",
      computer: name,
      untrusted: true,
      use: { tool: "discover", argument: "id", value: path(name) },
      ...more,
    });
    const items = [
      item("Studio", { access: "read-write", reachable: true }),
      item("Office", { access: "read-only", reachable: false, blocked: needs }),
      item("Attic", { access: "read-only", reachable: true, blocked: pluginAsksFirst }),
    ];
    const shown = await connected.discover();
    expect(shown).toEqual({ items, nextCursor: null });
    const details = [];
    for (const [at, name] of (["Studio", "Office", "Attic"] as const).entries()) {
      const detail = await connected.discover({ id: path(name) });
      // What a command on this copy names: the plugin, and its computer.
      expect(detail.item).toEqual({
        ...items[at],
        pluginId,
        requirements: {},
        computerId: deviceIds[name],
      });
      details.push(detail);
    }
    const told = JSON.stringify([shown, details, await connected.list()]);
    for (const hidden of ["Hidden", slug("Hidden"), alias("Hidden"), deviceIds.Hidden])
      expect(told).not.toContain(hidden);
    await expect(connected.discover({ id: path("Hidden") })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("says a plugin on one computer is read-only where that computer's rule makes it so", async () => {
    const { plugins } = await agent(["Office"]).list();
    expect(plugins).toEqual([expect.objectContaining({ access: "read-only", blocked: needs })]);
    const { items } = await agent(["Office"], ["Office"]).discover();
    expect(items).toEqual([expect.objectContaining({ access: "read-only", reachable: false })]);
  });

  it("reads one copy of several as a plugin that is on that computer alone", async () => {
    const ofSeveral = agent(names, ["Studio"]);
    const alone = agent(["Studio"], ["Studio"]);
    expect(await ofSeveral.list()).toEqual(await alone.list());
    expect(await ofSeveral.list({ pluginId })).toEqual(await alone.list({ pluginId }));
    const { items } = await alone.discover();
    expect(items).toEqual([expect.not.objectContaining({ computer: "Studio" })]);
    expect(await ofSeveral.discover()).toEqual({ items, nextCursor: null });
    // Its computer is named where a command is prepared, whether or not it is on others.
    const detail = await alone.discover({ id: path("Studio") });
    expect(detail.item).toMatchObject({ computer: "Studio", computerId: deviceIds.Studio });
    expect(await ofSeveral.discover({ id: path("Studio") })).toEqual(detail);
  });
});

it.each([
  ["a task", callTurnsOn, "active"],
  [
    "an agent in another app",
    "Tell the person to turn it on at https://home, then try again.",
    "unavailable",
  ],
])("says in the list what %s still needs of the person in macOS", async (_who, next, status) => {
  const needs = { code: "permission_required", message: "Calendar is off in macOS.", next };
  const handlers = new PluginToolHandlers({
    authority: { admit: () => ({}), listingGrant: async () => undefined },
    settings: { settings: async () => [] },
    owner: () => ({ agentInventory: async () => [] }),
    localProviders: {
      providers: async () => [
        {
          id: "app_server_calendar",
          name: "Calendar",
          slug: "calendar",
          version: "dpl_fixture",
          tools: [{ name: "list_events", readOnly: true }],
          needs,
        },
      ],
    },
  } as unknown as PluginToolHandlers["options"]);
  const result = await handlers.list({ caller, input: {}, operationKey: "list" });
  expect(result.local).toMatchObject([{ blocked: needs, status, toolCount: 1 }]);
});

it("counts only server tools within the installed plugin rule and the agent's grant", async () => {
  const pluginId = "app_fixture";
  const transportId = "fixture";
  const grant = grantAsHeld(
    {
      scope: "selected",
      tasks: false,
      resources: [
        {
          kind: "plugin",
          target: { kind: "installed", pluginId },
          access: "read",
          tools: ["list", "update", "other"],
        },
      ],
    },
    { devices: [], homes: [], resources: [], serverParts: [{ pluginId, transportId }] },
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

it("limits each visible link to the person's choice for its account and to the caller", async () => {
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
  const list = async (
    selected: boolean,
    accounts?: typeof limits,
    discoverId?: string,
    /** Accounts that ask first, of a plugin whose version came from here. */
    asks: { readonly author?: "catalog" | "agent"; readonly ids?: readonly string[] } = {},
  ) => {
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
            author: asks.author ?? "catalog",
            access: "all",
            accountAccess: accounts,
            decision: "allow",
            tools: { kind: "all" },
            linkedAccounts: accounts?.map((row) => row.accountId) ?? [],
            askUnlisted: !!accounts,
            accountRules:
              accounts?.map((row) => ({
                accountId: row.accountId,
                decision: asks.ids?.includes(row.accountId) ? "ask" : "allow",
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
    expect(await list(false, [])).toMatchObject({ links: [] });
    for (const access of ["read", "read-write"]) {
      const selection = [
        { accountId: "acc_work", access: "read" },
        { accountId: "acc_personal", access },
      ];
      expect(await list(false, selection)).toMatchObject({
        links: [
          { account: "acc_work", access: "read" },
          { account: "acc_personal", access },
        ],
      });
    }
    const limited = await list(true, limits);
    expect(limited).toMatchObject({
      links: [{ scope: "user", requirement: "mail", access: "read" }],
    });
    expect(JSON.stringify(limited)).not.toContain("acc_work");
    expect(JSON.stringify(limited)).not.toContain("acc_personal");
    grant.resources[0]!.accounts[0]!.access = "read-write";
    const writable = await list(true, limits);
    expect(writable).toMatchObject({ links: [{ account: "acc_work", access: "read-write" }] });
    expect(JSON.stringify(writable)).not.toContain("acc_personal");
    // One that asks first is there with the note, by its ID, and with no name for a grant.
    const personal = ["acc_personal"];
    expect(await list(false, limits, undefined, { ids: personal })).toMatchObject({
      links: [
        { account: "acc_work", access: "read-write" },
        { account: "acc_personal", access: "read", blocked: pluginAsksFirst },
      ],
    });
    grant.resources[0]!.accounts[0]!.access = "read";
    const asking = await list(true, limits, undefined, { ids: ["acc_work", ...personal] });
    expect("links" in asking && asking.links).toEqual([
      {
        account: "acc_work",
        scope: "user",
        requirement: "mail",
        access: "read",
        blocked: pluginAsksFirst,
      },
    ]);
    // A version an agent wrote is listed for no such account, so a call can't be what asks.
    expect(
      await list(true, limits, undefined, { author: "agent", ids: ["acc_work", ...personal] }),
    ).toMatchObject({ links: [{ account: "acc_work", blocked: pluginListedOnceAllowed }] });
  } finally {
    versions.mockRestore();
  }
});

describe("opensteer_plugin_catalog", () => {
  const mail = {
    id: "mail",
    name: "Mail",
    description: "Send mail\nand more",
    iconRef: null,
    runsOn: null,
    auth: [{ method: "key", kind: "secrets" as const, label: "API key" }],
  };
  const calendar = {
    ...mail,
    id: "apple-calendar",
    name: "Calendar",
    description: "Calendars on a Mac",
    auth: [],
    runsOn: {
      platforms: ["macos" as const],
      minimumOS: "14.0",
      permissions: ["calendars" as const],
      downloadBytes: 5_000_000,
    },
  };
  type Page = Awaited<ReturnType<PluginToolHandlers["options"]["catalog"]["list"]>>;
  function tool(page: Page, selected = false) {
    const list = vi.fn(async () => page);
    const handlers = new PluginToolHandlers({
      catalog: { list },
      store: { database: {} },
      authority: {
        admit: () => ({ caller: "run", mode: "automatic" }),
        listingGrant: async () =>
          selected ? { scope: "selected", tasks: true, resources: [] } : undefined,
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
    } as unknown as PluginToolHandlers["options"]).handlers();
    const read = () =>
      handlers.opensteer_plugin_catalog!({ caller, input: { search: "mail" }, operationKey: "k" });
    return { list, read };
  }

  it("says what a plugin runs on, what it needs and which installed plugin it is", async (test) => {
    const fromCatalog = vi.spyOn(PluginStore.prototype, "fromCatalog").mockResolvedValue([
      {
        id: "app_mail",
        activeVersion: 1,
        source: { origin: "catalog", id: "mail", installed: { version: 1, digest: "a" } },
      },
    ]);
    test.onTestFinished(() => fromCatalog.mockRestore());
    const page: Page = { items: [calendar, mail], cursor: "next", catalog: "listed" };
    const { list, read } = tool(page);
    const runsOn = { platforms: ["macos"], minimumOS: "14.0", permissions: ["calendars"] };
    const listed = [
      {
        id: "apple-calendar",
        name: "Calendar",
        description: "Calendars on a Mac",
        accounts: [],
        runsOn,
      },
      { id: "mail", name: "Mail", description: "Send mail", accounts: ["API key"] },
    ];
    expect(await read()).toEqual({
      items: [
        { ...listed[0], pluginId: null },
        { ...listed[1], pluginId: "app_mail" },
      ],
      cursor: "next",
    });
    expect(list).toHaveBeenCalledWith({ search: "mail", limit: 20 });
    // What is installed is the person's: a selected grant shows the public catalog alone.
    fromCatalog.mockClear();
    expect(await tool(page, true).read()).toEqual({ items: listed, cursor: "next" });
    expect(fromCatalog).not.toHaveBeenCalled();
  });

  it("without the feed lists what the Home carries, or says to retry, never an empty list", async (test) => {
    const fromCatalog = vi.spyOn(PluginStore.prototype, "fromCatalog").mockResolvedValue([]);
    test.onTestFinished(() => fromCatalog.mockRestore());
    expect(
      await tool({ items: [calendar], cursor: null, catalog: "unavailable" }).read(),
    ).toMatchObject({
      items: [{ id: "apple-calendar", pluginId: null }],
      next: expect.stringContaining("Only built-in"),
    });
    const error = await tool({ items: [], cursor: null, catalog: "unavailable" })
      .read()
      .then(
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

it.each(["allow", "ask"] as const)(
  "keeps the same plugin when a program looks again after an account decision of %s",
  async (answer) => {
    const pluginId = "plg_mail";
    const list = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "plg_other", slug: "mail", activeVersion: "v1", name: "Other" },
      ]);
    const handlers = new PluginToolHandlers({
      service: { list },
      agentWork: () => ({}),
      authority: {
        admit: () => ({ caller: "connection", mode: "automatic" }),
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
      settings: {
        settings: async () => [
          { pluginId, decision: "ask", access: "off", linkedAccounts: ["acc_work"] },
        ],
      },
      owner: () => ({ agentInventory: async () => [{ id: pluginId, namespace: "mail" }] }),
      access: () => ({ decision: async () => ({ answer }), ask: async () => null }),
    } as unknown as PluginToolHandlers["options"]).handlers();
    // The grant holds both plugins. Only the one the program started with can answer.
    const caller = {
      kind: "connection",
      userId: "usr_test",
      connectionId: "agc_test",
      grant: { scope: "everything" },
    } as unknown as AgentCaller;
    const error = await handlers.plugin_execute!({
      caller,
      input: { namespace: "tools.mail", code: "return 1" },
      operationKey: "mail",
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(list).toHaveBeenCalledTimes(2);
    expect(agentToolFailure(error, "write", undefined, true).code).toBe("not_found");
  },
);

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
  const call = async (
    access: "read" | "read-write",
    path: string,
    withheld: boolean | "at first" = false,
  ) => {
    let reads = 0;
    const handlers = new PluginToolHandlers({
      service: {
        list: async () => [],
        resolveTools: async ({ paths }: { paths: string[] }) => {
          reads += 1;
          return paths.map((each) => {
            const found = engine[each];
            // `withheld`: the engine leaves a blocked tool out, as it did before it said why.
            return found && !(withheld === "at first" ? reads === 1 : withheld)
              ? { plugin: provider, version: listed.version, ...found, name: listed.name }
              : null;
          });
        },
        search: async () => ({ items: [], namespaces: [], remaining: 0, next: null }),
      },
      localProviders: { providers: async () => [listed] },
      agentWork: () => ({}),
      authority: {
        admit: () => ({ caller: "connection", mode: "automatic" }),
        caller: () => undefined,
        scoped: (_caller: unknown, work: () => unknown) => work(),
      },
      settings: { settings: async () => [] },
    } as unknown as PluginToolHandlers["options"]).handlers();
    const caller = {
      kind: "connection",
      userId: "usr_test",
      connectionId: "agc_test",
      grant: grantAsHeld(
        {
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId: "plugin-fixture" },
              access,
            },
          ],
        },
        {
          devices: [],
          homes: [],
          resources: [],
          serverParts: [
            { pluginId: "plugin-fixture", transportId: provider.slice("app_server_".length) },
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

  it("finds a tool whose listing came while the call looked why it was not there", async () => {
    const path = `tools.${namespace}.x%2525`;
    expect(await call("read", path, true)).toBe(await absent("read"));
    expect(await call("read", path, "at first")).toContain(read.message);
  });

  it("tells the reason of the tool the engine names, in its own escaping", async () => {
    expect(await call("read-write", `tools.${namespace}.x%25`)).toContain(write.message);
    expect(await call("read", `tools.${namespace}.x%2525`)).toContain(read.message);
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
