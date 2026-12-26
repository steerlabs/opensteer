import { describe, expect, test, vi } from "vitest";
import { Effect, Schema } from "effect";
import {
  AccountId,
  AppId,
  AppSlug,
  VersionId,
  ToolName,
  Tool,
  ToolSearchListing,
  OwnerId,
  type AppAccounts,
  type ToolSearchInput,
  type PluginEngine,
} from "@opensteer/plugin-engine-sdk/core";
import {
  CurrentMcpExecution,
  callTools,
  canonical,
  executeProgram,
  makeExecutions,
  parseToolPath,
  resolveCatalogTools,
} from "@opensteer/plugin-engine-mcp";
import { compositeBackend } from "./engine-backend.js";
import type { engineAccounts } from "./engine-accounts.js";
import { PluginServiceError, type PluginHostProvider } from "./engine-protocol.js";
import { scopedAccountLinks } from "./plugin-permission.js";
import { localNamespace, localToolPath, localToolVersion } from "./provider-names.js";

test("a same-named local provider cannot hide either plugin or an unrelated tool", async () => {
  const apps = ["github", "unrelated"].map((slug) => ({
    id: AppId.make(`app_${slug}`),
    slug: AppSlug.make(slug),
    name: slug,
    activeVersion: VersionId.make("dpl_fixture"),
  }));
  const engine = {
    apps: { list: () => Effect.succeed(apps) },
    tools: {
      search: (input: ToolSearchInput) =>
        Effect.succeed({
          items: input.targets.map((target, index) => ({
            target: index,
            also: [],
            tool: Schema.decodeUnknownSync(Tool)({
              app: target.app,
              version: "dpl_fixture",
              name: "read",
              description: "Read",
              inputSchema: { type: "object" },
              readOnly: true,
            }),
          })),
          remaining: 0,
          missing: [],
        }),
      call: (input: { app: string }) => Effect.succeed({ status: "completed", value: input.app }),
    },
  } as unknown as PluginEngine;
  const accounts = {
    accounts: () => Effect.succeed({ app: {}, user: {} }),
  } as unknown as ReturnType<typeof engineAccounts>;
  const localProviderReads = vi.fn();
  const backend = compositeBackend(
    { engine, accounts, owner: OwnerId.make("owner") },
    { caller: "fixture", mode: "automatic" },
    {
      authorize: () => Effect.succeed({ allowed: true, grants: {} }),
      providers: () =>
        Effect.sync(() => {
          localProviderReads();
          return [
            {
              id: "app_server_fixture",
              name: "github",
              slug: "github",
              version: "dpl_fixture",
              tools: [
                {
                  name: "read",
                  description: "Read",
                  inputSchema: { type: "object" },
                  readOnly: true,
                },
              ],
            },
          ];
        }),
      call: () => Effect.succeed({ kind: "value", value: "local" }),
    },
  );
  const listed = await Effect.runPromise(backend.listApps());
  expect(new Set(listed.map((app) => app.slug)).size).toBe(3);
  expect(listed.map((app) => app.id)).toEqual([...apps.map((app) => app.id), "app_server_fixture"]);
  const found = await Effect.runPromise(
    backend.searchTools({
      query: "read",
      offset: 0,
      limit: 100,
      targets: listed.map((app) => ({
        app: app.id,
        listing: ToolSearchListing.make(app.id),
        accounts: { app: {}, user: {} },
        labels: [],
        scopes: [],
      })),
    }),
  );
  // Of equal matches the person's own computer comes first; none is hidden.
  const local = listed.find(({ id }) => id === "app_server_fixture")!;
  expect(found.items.map(({ tool }) => tool.app)).toEqual([
    local.id,
    ...listed.filter(({ id }) => id !== local.id).map(({ id }) => id),
  ]);
  apps.push({ ...apps[0]!, id: AppId.make("app_adversarial"), slug: local.slug });
  const updated = await Effect.runPromise(backend.listApps());
  expect(updated.find(({ id }) => id === local.id)?.slug).toBe(local.slug);
  expect(new Set(updated.map(({ slug }) => slug)).size).toBe(updated.length);
  for (const app of listed) {
    localProviderReads.mockClear();
    const result = await Effect.runPromise(
      backend
        .callTool({ app: app.id, tool: ToolName.make("read"), input: {} })
        .pipe(Effect.provideService(CurrentMcpExecution, "fixture")),
    );
    expect(result).toMatchObject({
      status: "completed",
      value: app.id === "app_server_fixture" ? "local" : app.id,
    });
    if (app.id !== "app_server_fixture") expect(localProviderReads).not.toHaveBeenCalled();
  }
});

test("a listing kept while a plugin was Off marks its writes once the plugin is Read-only", async () => {
  const app = AppId.make("app_cloud");
  const tool = (name: string, readOnly: boolean) =>
    Schema.decodeUnknownSync(Tool)({
      app,
      version: "dpl_fixture",
      name,
      description: name,
      inputSchema: { type: "object" },
      readOnly,
    });
  const engine = {
    tools: {
      list: () =>
        Effect.succeed({
          version: VersionId.make("dpl_fixture"),
          accounts: { app: {}, user: {} },
          items: [tool("read", true), tool("write", false)],
          routers: [],
        }),
    },
  } as unknown as PluginEngine;
  const accounts = {
    accounts: () => Effect.succeed({ app: {}, user: {} }),
  } as unknown as ReturnType<typeof engineAccounts>;
  let access: "off" | "read-only" = "off";
  const backend = compositeBackend(
    { engine, accounts, owner: OwnerId.make("owner") },
    { caller: "fixture", mode: "automatic" },
    {
      authorize: () => Effect.sync(() => ({ allowed: true, grants: { [app]: access } })),
      providers: () => Effect.succeed([]),
      call: () => Effect.succeed({ kind: "value", value: null }),
    },
  );
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromise(effect.pipe(Effect.provideService(CurrentMcpExecution, "fixture")));
  const { listing } = await run(backend.searchableTools({ app }));
  const search = () =>
    run(
      backend.searchTools({
        query: "",
        offset: 0,
        limit: 10,
        targets: [{ app, listing, accounts: { app: {}, user: {} }, labels: [], scopes: [] }],
      }),
    );
  expect((await search()).items.map(({ tool }) => tool.blocked)).toEqual([undefined, undefined]);
  access = "read-only";
  const blocked = (await search()).items.map(({ tool }) => [tool.name, tool.blocked]);
  expect(blocked[0]).toEqual(["read", undefined]);
  expect(blocked[1]?.[0]).toBe("write");
  expect(blocked[1]?.[1]).toBeDefined();
});

test("resolves each path to the tool the engine's own escaping names, a blocked one with its reason", async () => {
  // A write named "x%" (its path `x%25`) and a read named "x%25" (its path `x%2525`), each kept
  // from running now for its own reason.
  const write = { code: "unavailable", message: "The write cannot run now.", next: "Continue." };
  const read = { code: "unavailable", message: "The read cannot run now.", next: "Continue." };
  const backend = compositeBackend(
    undefined,
    { caller: "fixture", mode: "automatic" },
    {
      authorize: () => Effect.succeed({ allowed: true, grants: {} }),
      providers: () =>
        Effect.succeed([
          {
            id: "app_server_fixture",
            name: "Tools server",
            slug: "tools-server",
            version: "dpl_fixture",
            tools: [
              { name: "x%", description: "Write", inputSchema: { type: "object" } },
              {
                name: "x%25",
                description: "Read",
                inputSchema: { type: "object" },
                readOnly: true,
              },
              {
                name: "open",
                description: "Open",
                inputSchema: { type: "object" },
                readOnly: true,
              },
            ],
            toolBlockers: { "x%": write, "x%25": read },
          },
        ]),
      call: () => Effect.succeed({ kind: "value", value: null }),
    },
  );
  const [app] = await Effect.runPromise(backend.listApps());
  const resolve = (paths: string[]) =>
    Effect.runPromise(
      resolveCatalogTools(backend, paths).pipe(
        Effect.provideService(CurrentMcpExecution, "fixture"),
      ),
    );
  const named = {
    plugin: "app_server_fixture",
    name: "Tools server",
    version: expect.stringMatching(/^dpl_/u),
  };
  const bracket = (segment: string) =>
    `tools[${JSON.stringify(app!.slug)}][${JSON.stringify(segment)}]`;
  expect(
    await resolve([
      `${app!.slug}.x%25`,
      bracket("x%25"),
      bracket("x%2525"),
      `${app!.slug}.open`,
      `${app!.slug}.missing`,
    ]),
  ).toEqual([
    { ...named, tool: "x%", readOnly: false, blocked: write },
    { ...named, tool: "x%", readOnly: false, blocked: write },
    { ...named, tool: "x%25", readOnly: true, blocked: read },
    { ...named, tool: "open", readOnly: true },
    null,
  ]);
});

test("canonical and parseToolPath never throw on invalid bracket strings and extract namespaces cleanly", () => {
  const malformed = 'tools["fixture"]["line\nbreak"]';
  expect(() => canonical(malformed)).not.toThrow();
  expect(canonical(malformed)).toBe(malformed);
  expect(parseToolPath(malformed)).toEqual({
    canonical: malformed,
    namespace: null,
    malformed: true,
  });
  expect(parseToolPath('tools["my.plugin"]["line\\nbreak"]')).toEqual({
    canonical: "my.plugin.line\nbreak",
    namespace: "my.plugin",
    malformed: false,
  });
  expect(parseToolPath('tools["fixture"]')).toEqual({
    canonical: "fixture",
    namespace: null,
    malformed: false,
  });
});

test("a single slot uses its newest link and never falls back to an older shared account", () => {
  const accounts = [{ id: "work" }, { id: "personal" }];
  const slots = {
    service: { cardinality: "one" as const, accounts },
    multiple: { cardinality: "many" as const, accounts },
  };
  const limits = [
    { accountId: "work", access: "read-write" as const },
    { accountId: "personal", access: "read" as const },
  ];
  expect(scopedAccountLinks(slots, limits).service?.accounts).toEqual([{ id: "personal" }]);
  const writes = scopedAccountLinks(slots, limits, true);
  expect(writes.service?.accounts).toEqual([]);
  expect(writes.multiple?.accounts).toEqual([{ id: "work" }]);
  expect(scopedAccountLinks(slots, undefined)).toBe(slots);
});

describe.each([
  ["a direct call", true],
  ["a program", false],
] as const)("%s of a Mac's plugin", (_, direct) => {
  const id = "app_server_calendar";
  const tools = {
    list_events: {
      name: "list_events",
      description: "Lists events.",
      inputSchema: { type: "object" },
      readOnly: true,
    },
    create_event: {
      name: "create_event",
      description: "Creates an event.",
      inputSchema: { type: "object" },
      readOnly: false,
    },
  };
  type Name = keyof typeof tools;
  type Provider = PluginHostProvider;

  /** Calls one tool. Its plugin is updated once the call was resolved and before it is made. */
  async function call(
    name: Name,
    options: {
      readonly update?: (tools: Provider["tools"]) => Provider["tools"];
      readonly pinned?: string;
      readonly refused?: true;
      readonly fails?: () => Error;
    } = {},
  ) {
    let provider: Provider = {
      id,
      name: "Calendar",
      slug: localNamespace("calendar", id),
      version: "dpl_one",
      tools: Object.values(tools),
    };
    const sent: string[] = [];
    const backend = compositeBackend(
      undefined,
      { caller: "fixture", mode: "automatic" },
      {
        authorize: ({ operation }) =>
          Effect.sync(() => {
            if (operation !== "callTool") return { allowed: true };
            if (options.update && provider.version === "dpl_one")
              provider = { ...provider, version: "dpl_two", tools: options.update(provider.tools) };
            return {
              allowed: !options.refused,
              ...(options.pinned ? { pinnedTool: options.pinned } : {}),
            };
          }),
        providers: () => Effect.sync(() => [provider]),
        call: ({ tool }) => {
          sent.push(tool);
          return options.fails
            ? Effect.fail(options.fails())
            : Effect.succeed({ kind: "value" as const, value: "done" });
        },
      },
      direct,
    );
    const path = localToolPath(provider.slug, name);
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const manager = yield* makeExecutions({
            timeoutMs: 10_000,
            maxToolCalls: 10,
            interactionTtlMs: 60_000,
          });
          return yield* manager.execute(
            "fixture",
            backend,
            direct
              ? callTools({ calls: { path, input: {} } })
              : executeProgram(`return await ${path}({});`),
            "result",
            "client",
          );
        }),
      ),
    );
    const told = JSON.stringify(result);
    // An error's own name is no word an agent can act on.
    expect(told).not.toMatch(/"message":"\w*(?:Error|Failed)"/u);
    return { sent, told };
  }

  test.each(["list_events", "create_event"] as const)(
    "goes to the new version once when %s is the same there",
    async (name) => {
      for (const pinned of [undefined, localToolVersion({}, tools[name])]) {
        const { sent, told } = await call(name, {
          update: (now) => [...now, { ...tools.list_events, name: "find_events" }],
          ...(pinned ? { pinned } : {}),
        });
        expect(sent).toEqual([name]);
        expect(told).toContain('"done"');
      }
    },
  );

  test.each<[string, (tool: Provider["tools"][number]) => Provider["tools"]]>([
    ["takes something else", (tool) => [{ ...tool, inputSchema: { type: "array" } }]],
    ["does something else", (tool) => [{ ...tool, description: "Does more." }]],
    ["reads no more, or reads now", (tool) => [{ ...tool, readOnly: tool.readOnly !== true }]],
    ["is gone", () => []],
  ])("is not made and says so when the tool %s", async (_change, change) => {
    for (const name of Object.keys(tools) as Name[]) {
      const { sent, told } = await call(name, {
        update: (now) => now.flatMap((tool) => (tool.name === name ? change(tool) : [tool])),
      });
      expect(sent).toEqual([]);
      expect(told).toContain("This local tool was removed or changed.");
      expect(told).toContain("not_found");
    }
  });

  test("is not made when the tool changed, or moved, since the agent's work was allowed", async () => {
    for (const pinned of [
      localToolVersion({}, { ...tools.create_event, description: "Drafts an event." }),
      localToolVersion({ place: "another computer" }, tools.create_event),
    ]) {
      const { sent, told } = await call("create_event", { pinned });
      expect(sent).toEqual([]);
      expect(told).toContain("This local tool was removed or changed.");
    }
  });

  test("says what an agent can act on when it is refused or fails, and nothing of the Home's", async () => {
    const refused = await call("list_events", { refused: true });
    expect(refused.sent).toEqual([]);
    expect(refused.told).toContain("access_denied");
    expect(refused.told).toContain("Plugin operation is unavailable to this caller.");
    const secret = "connection to /Users/person/home.db failed";
    for (const fails of [
      () => new PluginServiceError("engine", secret),
      () => new Error(secret),
      () => {
        throw new Error(secret);
      },
    ]) {
      const read = await call("list_events", { fails });
      expect(read.told).toContain("Plugin operation could not complete.");
      expect(read.told).toContain("You can retry this read.");
      const write = await call("create_event", { fails });
      expect(write.sent).toEqual(["create_event"]);
      expect(write.told).toContain("Check current state before repeating a change.");
      for (const { told } of [read, write]) expect(told).not.toContain("home.db");
    }
  });
});

describe("per-call account confinement", () => {
  const app = AppId.make("app_mail");
  const version = VersionId.make("dpl_mail");
  const accA = AccountId.make("acc_a");
  const accB = AccountId.make("acc_b");
  const accC = AccountId.make("acc_c");

  test("a call naming accountId narrows a many() user slot to that account alone", async () => {
    const calledWith: AppAccounts[] = [];
    const authorized: Array<{
      operation: string;
      requestedAccountId?: string;
      userAccounts?: string[];
    }> = [];
    const recorded: Array<{ userAccounts: readonly string[] | undefined }> = [];
    const engine = {
      apps: {
        get: () =>
          Effect.succeed({
            id: app,
            slug: AppSlug.make("mail"),
            name: "Mail",
            activeVersion: version,
          }),
      },
      tools: {
        call: (input: { accounts: AppAccounts }) => {
          calledWith.push(input.accounts);
          return Effect.succeed({ status: "completed", value: "ok" });
        },
        resume: () => Effect.succeed({ status: "completed", value: "resumed" }),
      },
    } as unknown as PluginEngine;
    let linked: AppAccounts = { app: {}, user: { service: [accA, accB] } };
    const accounts = {
      accounts: () => Effect.sync(() => linked),
    } as unknown as ReturnType<typeof engineAccounts>;
    const backend = compositeBackend(
      { engine, accounts, owner: OwnerId.make("owner") },
      { caller: "fixture", mode: "automatic" },
      {
        authorize: (input) => {
          authorized.push({
            operation: input.operation,
            ...(input.requestedAccountId ? { requestedAccountId: input.requestedAccountId } : {}),
            ...(input.userAccounts ? { userAccounts: input.userAccounts } : {}),
          });
          return Effect.succeed({ allowed: true, grants: {} });
        },
        providers: () => Effect.succeed([]),
        call: () => Effect.succeed({ kind: "value", value: null }),
      },
      false,
      false,
      (target) => recorded.push({ userAccounts: target.userAccounts }),
    );
    const run = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromise(effect.pipe(Effect.provideService(CurrentMcpExecution, "fixture")));

    // Naming accA exposes only accA to the plugin isolate, never accB.
    await run(
      backend.callTool({
        app,
        tool: ToolName.make("named.send"),
        kind: "mutation",
        input: { accountId: accA, input: { to: "person@example.com" } },
      }),
    );
    expect(calledWith[0]).toEqual({ app: {}, user: { service: [accA] } });
    expect(recorded[0]).toEqual({ userAccounts: [accA] });
    expect(authorized).toContainEqual({
      operation: "callTool",
      userAccounts: [accA],
    });

    // Another account the call names beside it is one it works with too: a copy from one to another.
    linked = { app: {}, user: { service: [accA, accB, accC] } };
    await run(
      backend.callTool({
        app,
        tool: ToolName.make("copy"),
        kind: "mutation",
        input: { accountId: accA, to: accC },
      }),
    );
    expect(calledWith.pop()).toEqual({ app: {}, user: { service: [accA, accC] } });
    linked = { app: {}, user: { service: [accA, accB] } };

    // Calling a tool without accountId still passes every permitted linked account.
    await run(
      backend.callTool({
        app,
        tool: ToolName.make("list"),
        kind: "query",
        input: {},
      }),
    );
    expect(calledWith[1]).toEqual({ app: {}, user: { service: [accA, accB] } });

    // Two separate one() slots stay intact even when input carries accountId.
    linked = { app: {}, user: { serviceA: [accA], serviceB: [accB] } };
    await run(
      backend.callTool({
        app,
        tool: ToolName.make("dual"),
        kind: "query",
        input: { accountId: accB },
      }),
    );
    expect(calledWith[2]).toEqual({ app: {}, user: { serviceA: [accA], serviceB: [accB] } });

    // Resuming an approval for accA revalidates against the narrowed selection:
    // adding an unrelated account accC does not break accA's approval, while removing accA does.
    linked = { app: {}, user: { service: [accA, accB, accC] } };
    const pending = {
      status: "approval-required" as const,
      requestId: "apr_fixture" as never,
      expiresAt: Date.now() + 60_000,
      elicitation: {
        mode: "form" as const,
        message: "Send?",
        requestedSchema: { type: "object", properties: {} },
      },
      invocation: {
        app,
        owner: OwnerId.make("owner"),
        version,
        tool: ToolName.make("named.send"),
        kind: "mutation" as const,
        input: { accountId: accA, input: { to: "person@example.com" } },
        accounts: { app: {}, user: { service: [{ id: accA }] } },
      },
    };
    await expect(
      run(backend.resumeInvocation(pending as never, { action: "accept", content: {} })),
    ).resolves.toMatchObject({ status: "completed", value: "resumed" });

    linked = { app: {}, user: { service: [accB] } };
    await expect(
      run(backend.resumeInvocation(pending as never, { action: "accept", content: {} })),
    ).rejects.toMatchObject({
      explanation: "Linked accounts changed while approval was pending",
    });
  });

  test("mode==='ask' write review re-authorizes with requestedAccountId and narrowed selection", async () => {
    const seenRequested: Array<string | undefined> = [];
    const calledWith: AppAccounts[] = [];
    const engine = {
      apps: {
        get: () =>
          Effect.succeed({
            id: app,
            slug: AppSlug.make("mail"),
            name: "Mail",
            activeVersion: version,
          }),
      },
      tools: {
        call: (input: { accounts: AppAccounts }) => {
          calledWith.push(input.accounts);
          return Effect.succeed({ status: "completed", value: "ok" });
        },
      },
    } as unknown as PluginEngine;
    const accounts = {
      accounts: () => Effect.succeed({ app: {}, user: { service: [accA, accB] } }),
    } as unknown as ReturnType<typeof engineAccounts>;
    const backend = compositeBackend(
      { engine, accounts, owner: OwnerId.make("owner") },
      { caller: "fixture", mode: "ask" },
      {
        authorize: (input) => {
          if (input.operation === "callTool" && input.userAccounts === undefined)
            seenRequested.push(input.requestedAccountId);
          return Effect.succeed({ allowed: true, grants: {} });
        },
        providers: () => Effect.succeed([]),
        call: () => Effect.succeed({ kind: "value", value: null }),
      },
      false,
      false,
      () => {},
      { pending: new Map(), namespaces: new Map([[app, "mail"]]), refusals: [] },
    );
    await Effect.runPromise(
      backend
        .callTool(
          {
            app,
            tool: ToolName.make("named.send"),
            kind: "mutation",
            input: { accountId: accA, input: { to: "person@example.com" } },
          },
          { elicitation: () => Effect.succeed({ action: "accept", content: {} }) },
        )
        .pipe(Effect.provideService(CurrentMcpExecution, "fixture")),
    );
    expect(seenRequested).toEqual([accA, accA]);
    expect(calledWith).toEqual([{ app: {}, user: { service: [accA] } }]);
  });

  test("a tool that writes for some account still runs for one whose own only reads", async () => {
    const kinds: (string | undefined)[] = [];
    const engine = {
      apps: { get: () => Effect.succeed({ id: app, activeVersion: version }) },
      tools: {
        call: ({ kind }: { kind?: string }) => {
          kinds.push(kind);
          return kind === "query"
            ? Effect.succeed({ status: "completed", value: "ok" })
            : Effect.fail({ _tag: "ToolKindMismatch", requested: kind, actual: "query" });
        },
      },
    } as unknown as PluginEngine;
    const accounts = {
      accounts: () => Effect.succeed({ app: {}, user: { service: [accA, accB] } }),
    } as unknown as ReturnType<typeof engineAccounts>;
    const backend = compositeBackend(
      { engine, accounts, owner: OwnerId.make("owner") },
      { caller: "fixture", mode: "automatic" },
      {
        authorize: () => Effect.succeed({ allowed: true, grants: {} }),
        providers: () => Effect.succeed([]),
        call: () => Effect.succeed({ kind: "value", value: null }),
      },
    );
    const called = await Effect.runPromise(
      backend
        .callTool({
          app,
          tool: ToolName.make("named.sync"),
          kind: "mutation",
          input: { accountId: accA, input: {} },
        })
        .pipe(Effect.provideService(CurrentMcpExecution, "fixture")),
    );
    expect(called).toMatchObject({ status: "completed", value: "ok" });
    expect(kinds).toEqual(["mutation", "query"]);
  });
});
