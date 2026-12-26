import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createId, type AgentGrant } from "@opensteer/core";
import {
  companyInForce,
  PluginStore,
  type OpensteerStore,
  type PluginAgentStore,
} from "@opensteer/database";
import type { AgentCaller } from "../mcp/agent-caller.js";
import {
  pluginAccountLimits,
  PluginAuthority,
  pluginCaller,
  type OwnCall,
} from "./plugin-authority.js";
import { accountAsksFirst } from "./plugin-decision.js";
import { PluginExecutions } from "./plugin-executions.js";

beforeEach(() => {
  // No plugin has a server: no provider name stands for another plugin.
  vi.spyOn(PluginStore.prototype, "inventoryPage").mockResolvedValue({
    items: [],
    nextCursor: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("a named server outside the first inventory page uses just its plugin's settings", async () => {
  const owner = createId("user");
  const pluginId = "app_notes";
  const installationId = "other";
  const settings = vi.fn(async () => []);
  const inventory = vi.mocked(PluginStore.prototype.inventoryPage);
  inventory.mockImplementation(async (_, query) => ({
    items:
      query.serverProviderId === installationId
        ? [
            {
              id: pluginId,
              server: true,
              sandbox: false,
              installations: [
                { installationId: pluginId },
                {
                  installationId,
                  accessRule: "refuse",
                  accessPolicy: { use: true, rules: { preset: "allow" } },
                },
              ],
            } as never,
          ]
        : [],
    nextCursor: null,
  }));
  const authority = new PluginAuthority({
    store: {} as OpensteerStore,
    settings: { settings } as unknown as PluginAgentStore,
    owner: async () => owner,
  });
  const input = { caller: "personal", mode: "automatic", operation: "background" } as const;
  expect(await authority.authorize({ ...input, plugin: "app_server_other" })).toMatchObject({
    allowed: false,
  });
  expect(settings).toHaveBeenCalledExactlyOnceWith(owner, pluginId);
  expect(inventory).toHaveBeenCalledExactlyOnceWith(
    owner,
    expect.objectContaining({ serverProviderId: installationId }),
  );
  expect(await authority.authorize({ ...input, plugin: "app_server_missing" })).toMatchObject({
    allowed: false,
  });
  expect(settings).toHaveBeenCalledTimes(1);
  await authority.authorize({ ...input, plugin: pluginId });
  expect(settings).toHaveBeenLastCalledWith(owner, pluginId);
  await authority.authorize({ ...input, operation: "search" });
  expect(settings).toHaveBeenLastCalledWith(owner, undefined);
  expect(inventory).toHaveBeenLastCalledWith(owner, { limit: expect.any(Number) });
});

test.each(["page", "webhook"])(
  "rechecks standing access for an owner %s after the engine startup wait",
  async (operation) => {
    const owner = createId("user");
    const authority = new PluginAuthority({
      store: {} as OpensteerStore,
      settings: {
        settings: async () => [
          {
            pluginId: "app_test",
            access: "off",
            decision: "refuse",
            tools: { kind: "all" },
            accountRules: [],
          },
        ],
      } as unknown as PluginAgentStore,
      owner: async () => owner,
    });
    expect(
      await authority.authorize({
        caller: "personal",
        mode: "automatic",
        operation,
        plugin: "app_test",
      }),
    ).toMatchObject({ allowed: false });
  },
);

test.each(["all", "read-only", "off"] as const)(
  "background execution requires all access: %s",
  async (access) => {
    const authority = new PluginAuthority({
      store: {} as OpensteerStore,
      settings: {
        settings: async () => [
          {
            pluginId: "app_test",
            access,
            decision: access === "off" ? "refuse" : "allow",
            tools: { kind: "all" },
            accountRules: [],
          },
        ],
      } as unknown as PluginAgentStore,
      owner: async () => createId("user"),
    });
    expect(
      await authority.authorize({
        caller: "personal",
        mode: "automatic",
        operation: "background",
        plugin: "app_test",
      }),
    ).toMatchObject({ allowed: access === "all" });
  },
);

test("the engine must account for every link in a single dispatch, in either order", async () => {
  const owner = createId("user");
  const authority = new PluginAuthority({
    store: {} as OpensteerStore,
    settings: {
      settings: async () => [
        {
          pluginId: "app_test",
          access: "all",
          decision: "allow",
          tools: { kind: "all" },
          askUnlisted: true,
          linkedAccounts: ["acc_work", "acc_private", "acc_unlisted"],
          accountRules: [
            { accountId: "acc_work", decision: "allow", tools: { kind: "readOnly" } },
            { accountId: "acc_private", decision: "allow", tools: { kind: "all" } },
          ],
        },
      ],
    } as unknown as PluginAgentStore,
    owner: async () => owner,
  });
  const dispatch = (write: boolean, ...userAccounts: string[]) =>
    authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "background",
      plugin: "app_test",
      version: "v1",
      tool: "mail",
      write,
      userAccounts,
    });
  expect(await dispatch(true, "acc_private")).toMatchObject({ allowed: true });
  for (const ids of [
    ["acc_private", "acc_work"],
    ["acc_work", "acc_private"],
  ]) {
    expect(await dispatch(true, ...ids)).toMatchObject({ allowed: false });
    expect(await dispatch(false, ...ids)).toMatchObject({ allowed: true });
  }
  expect(await dispatch(false, "acc_private", "acc_unlisted")).toMatchObject({
    allowed: false,
    reason: "plugin-ask",
  });
});

test("a sandbox's own call that nobody watches keeps to the plugin's tools and accounts", async () => {
  const owner = createId("user");
  vi.spyOn(PluginStore.prototype, "get").mockResolvedValue({
    version: { sandbox: { deploymentId: "v1" } },
  } as never);
  const authority = new PluginAuthority({
    store: {} as OpensteerStore,
    settings: {
      settings: async () => [
        {
          pluginId: "app_test",
          access: "all",
          decision: "allow",
          tools: { kind: "selected", names: ["list", "send"] },
          askUnlisted: false,
          linkedAccounts: ["acc_ask", "acc_open", "acc_off"],
          accountRules: [
            { accountId: "acc_ask", decision: "ask", tools: { kind: "all" } },
            { accountId: "acc_off", decision: "refuse", tools: { kind: "all" } },
          ],
        },
      ],
    } as unknown as PluginAgentStore,
    owner: async () => owner,
  });
  const dispatch = async (own: OwnCall, write: boolean, tool: string, userAccounts: string[]) => {
    authority.pinOwnerCall("owner:call", owner, "app_test", "v1", undefined, own);
    const { allowed } = await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "call",
      plugin: "app_test",
      version: "v1",
      execution: "owner:call",
      tool,
      write,
      userAccounts,
    });
    return allowed;
  };
  const call = (unattended: boolean, tool: string, ...userAccounts: string[]) =>
    dispatch({ unattended, readOnly: false }, true, tool, userAccounts);
  expect(await call(true, "send", "acc_open")).toBe(true);
  expect(await call(true, "erase", "acc_open")).toBe(false);
  expect(await call(true, "erase")).toBe(false);
  expect(await call(true, "send", "acc_ask")).toBe(false);
  expect(await call(true, "send", "acc_off")).toBe(false);
  // The person's own call, and whatever it calls in turn, is theirs.
  expect(await call(false, "erase", "acc_off")).toBe(true);
  expect(authority.ownCall({ executionId: "owner:call" }).unattended).toBe(false);
  await call(true, "send");
  expect(authority.ownCall({ executionId: "owner:call" }).unattended).toBe(true);
  // A webhook and a workflow name no execution, and a schedule names its own.
  const background = { unattended: true, readOnly: false };
  expect(authority.ownCall({})).toEqual(background);
  expect(authority.ownCall({ executionId: "pex_scheduled" })).toEqual(background);

  // A surface that reads by itself has the same limits, and nothing it dispatches writes.
  const surface = { unattended: true, readOnly: true };
  expect(await dispatch(surface, false, "list", ["acc_open"])).toBe(true);
  expect(await dispatch(surface, false, "erase", [])).toBe(false);
  expect(await dispatch(surface, false, "list", ["acc_ask"])).toBe(false);
  expect(await dispatch(surface, false, "list", ["acc_off"])).toBe(false);
  expect(await dispatch(surface, true, "send", ["acc_open"])).toBe(false);
  expect(authority.ownCall({ executionId: "owner:call" })).toEqual(surface);
  // Once answered it is over, so code that still runs reaches nothing under it.
  expect(authority.ownerCallLive("owner:call")).toBe(true);
  authority.endOwnerCall("owner:call");
  expect(authority.ownerCallLive("owner:call")).toBe(false);
  expect(() => authority.ownCall({ executionId: "owner:call" })).toThrow(
    expect.objectContaining({ code: "not_found" }),
  );
});

test("the company's word stops the person's own call, which their own Off does not", async () => {
  const owner = createId("user");
  vi.spyOn(PluginStore.prototype, "get").mockResolvedValue({
    version: { sandbox: { deploymentId: "v1" } },
  } as never);
  const decide = async (refused: string | undefined, operation: string, pinned = false) => {
    const authority = new PluginAuthority({
      store: {} as OpensteerStore,
      settings: {
        settings: async () => [
          {
            pluginId: "app_test",
            access: "off",
            decision: "refuse",
            tools: { kind: "all" },
            askUnlisted: false,
            accountRules: [],
            ...(refused ? { refused } : {}),
          },
        ],
      } as unknown as PluginAgentStore,
      owner: async () => owner,
    });
    if (pinned)
      authority.pinOwnerCall("owner:call", owner, "app_test", "v1", undefined, {
        readOnly: false,
        unattended: false,
      });
    const { allowed, codeRefused } = await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation,
      plugin: "app_test",
      ...(pinned ? { version: "v1", execution: "owner:call", tool: "read", write: false } : {}),
    });
    return [allowed, codeRefused ?? false];
  };
  const reason = "Not allowed by Acme.";
  expect(await decide(undefined, "call", true)).toEqual([true, false]);
  expect(await decide(reason, "call", true)).toEqual([false, false]);
  for (const operation of ["webhook", "page", "background", "personWorkflow", "activate"])
    expect((await decide(reason, operation))[0], operation).toBe(false);
  // It can still be looked at and taken apart, and none of its code runs for that.
  for (const operation of ["detail", "manage", "unlinkAccount", "remove"])
    expect(await decide(reason, operation), operation).toEqual([true, true]);
});

test("retires completed occurrences while retaining a handed-off execution", async () => {
  const authority = new PluginAuthority({
    store: {} as OpensteerStore,
    settings: {} as PluginAgentStore,
    owner: async () => createId("user"),
  });
  const caller = {
    kind: "program",
    key: "trigger:occurrence",
    userId: createId("user"),
    accessMode: "full-access",
    anchor: { id: createId("thread") },
    program: { kind: "trigger" },
  } as unknown as import("../mcp/agent-caller.js").AgentCaller;
  let key = "";
  await authority.scoped(caller, async () => {
    key = authority.admit(caller).caller;
    authority.execution("pending", key, true);
  });
  expect(authority.caller(key)).toBe(caller);
  await authority.scoped(caller, async () => {
    authority.execution("pending", key, false);
    expect(authority.caller(key)).toBeUndefined();
  });
  expect(authority.caller(key)).toBeUndefined();
  for (let occurrence = 0; occurrence < 30; occurrence++) {
    const next = { ...caller, key: `trigger:${occurrence}` };
    await authority.scoped(next, async () => {
      key = authority.admit(next).caller;
    });
    expect(authority.caller(key)).toBeUndefined();
  }
});

test("a full-access Run is refused every operation that is not listed for agents", async () => {
  const owner = createId("user");
  const authority = new PluginAuthority({
    store: {
      company: { policy: null },
      getThreadForOwner: async () => ({ accessMode: "full-access" }),
      assertActiveGrant: async () => undefined,
    } as unknown as OpensteerStore,
    settings: { settings: async () => [] } as unknown as PluginAgentStore,
    owner: async () => owner,
  });
  const caller = {
    kind: "run",
    userId: owner,
    thread: { id: createId("thread") },
    accessMode: "full-access",
    claims: { runId: createId("run") },
  } as unknown as AgentCaller;
  await authority.scoped(caller, async () => {
    const context = authority.admit(caller);
    expect(await authority.authorize({ ...context, operation: "search" })).toMatchObject({
      allowed: true,
    });
    for (const operation of ["scheduleApprovals", "detail", "manage", "anOperationAddedLater"])
      expect(
        await authority.authorize({ ...context, operation, plugin: "app_test" }),
        operation,
      ).toMatchObject({ allowed: false });
  });
});

test("a plugin execution resumes only under the lineage and grant revision that started it", async () => {
  const userId = createId("user");
  const thread = { id: createId("thread"), accessMode: "full-access" };
  const lineaged = (
    agentConnectionId: string,
    grantRevision: number,
    accessMode: "full-access" | "approval-required" = "full-access",
  ) =>
    ({
      kind: "run",
      key: "run:plugin",
      userId,
      accessMode,
      thread,
      claims: { runId: createId("run"), threadId: thread.id },
      agentConnection: {
        agentConnectionId,
        grant: { scope: "everything" },
        grantRevision,
        consentVersion: 2,
        accessMode: "full-access",
      },
    }) as unknown as AgentCaller;
  const started = lineaged("mcn_first", 1);
  const row = {
    id: "pex_started",
    ownerUserId: userId,
    caller: `${pluginCaller(started).caller}:1`,
    mode: "automatic",
    state: "completed",
    requestId: null,
    result: {
      data: { secret: "read under revision 1" },
      targets: [{ plugin: "app_test", version: "v1", write: false }],
    },
    reason: null,
    admittedAccessMode: "full-access",
  };
  let allowResult = true;
  const executions = new PluginExecutions({
    records: { execution: async (id: string) => (id === row.id ? row : null) },
    authority: {
      scoped: async (_caller: unknown, work: () => Promise<unknown>) => work(),
      assert: async () => {},
      admit: pluginCaller,
      canReadResult: async (_context: unknown, _mode: unknown) => allowResult,
    },
    service: { request: async () => true },
  } as unknown as ConstructorParameters<typeof PluginExecutions>[0]);
  expect(await executions.resume(started, row.id)).toMatchObject({
    result: { secret: "read under revision 1" },
  });
  const { agentConnection: _, ...owner } = started as AgentCaller & { agentConnection: unknown };
  // A later revision, another connection, the person's own work, or the same lineage after its
  // effective mode dropped: none gets the earlier result.
  for (const later of [lineaged("mcn_first", 2), lineaged("mcn_second", 1), owner as AgentCaller]) {
    const refused = await executions.resume(later, row.id).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect(refused).toMatchObject({ error: { code: "forbidden" } });
    expect(JSON.stringify(refused)).not.toContain("read under revision 1");
  }
  allowResult = false;
  const lowerMode = await executions.resume(lineaged("mcn_first", 1, "approval-required"), row.id);
  expect(lowerMode).toMatchObject({ status: "completed" });
  expect(lowerMode).not.toHaveProperty("result");
});

test("lists a catalog plugin for the accounts that ask first, and an agent's version without them", () => {
  const row = (author: "catalog" | "agent") =>
    ({
      pluginId: "app_mail",
      author,
      decision: "allow",
      tools: { kind: "all" },
      askUnlisted: false,
      accountRules: [
        { accountId: "acc_personal", decision: "ask", tools: { kind: "all" } },
        { accountId: "acc_shared", decision: "refuse", tools: { kind: "all" } },
      ],
      linkedAccounts: ["acc_work", "acc_personal", "acc_shared"],
    }) as unknown as Awaited<ReturnType<PluginAgentStore["settings"]>>[number];
  const work = { accountId: "acc_work", access: "read-write" };
  const personal = { accountId: "acc_personal", access: "read-write" };
  expect(pluginAccountLimits([row("catalog")])).toMatchObject({
    accountAccess: { app_mail: [work] },
    askAccounts: { app_mail: [personal] },
    listedAccounts: { app_mail: [work, personal] },
  });
  // An agent can publish or activate its own version without a word to the person, and the accounts
  // stay linked: what lists it may not read one of them before they said yes to it.
  const written = pluginAccountLimits([row("agent")]);
  expect(written).toMatchObject({
    accountAccess: { app_mail: [work] },
    askAccounts: { app_mail: [personal] },
  });
  expect(written).not.toHaveProperty("listedAccounts");

  const given = (accountId: string): AgentGrant => ({
    scope: "selected",
    tasks: false,
    resources: [
      {
        kind: "plugin",
        target: { kind: "installed", pluginId: "app_mail" },
        access: "read-write",
        accounts: [{ accountId, access: "read" }],
      },
    ],
  });
  expect(pluginAccountLimits([row("catalog")], given("acc_personal")).listedAccounts).toEqual({
    app_mail: [{ accountId: "acc_personal", access: "read" }],
  });
  // Nothing it was given asks: it is listed as ever.
  expect(pluginAccountLimits([row("catalog")], given("acc_work"))).not.toHaveProperty(
    "listedAccounts",
  );
});

test("a tool asks first where only accounts that do could serve it", () => {
  const router = (...accounts: string[]) => ({
    type: "object",
    anyOf: accounts.map((id) => ({
      type: "object",
      properties: { accountId: { type: "string", const: id }, input: { type: "object" } },
      required: ["accountId", "input"],
    })),
  });
  const asks = (
    inputSchema: unknown,
    allowed: readonly string[],
    ask: readonly string[],
    readOnly = false,
  ) => {
    const rows = (ids: readonly string[]) =>
      ids.map((accountId) => ({ accountId, access: "read-write" as const }));
    return accountAsksFirst(
      { accountAccess: { app_mail: rows(allowed) }, askAccounts: { app_mail: rows(ask) } },
      "app_mail",
      { name: "send", readOnly, inputSchema },
    );
  };
  expect(asks(router("work"), [], ["work"])).toBe(true);
  expect(asks(router("work", "personal"), [], ["work", "personal"])).toBe(true);
  expect(asks(router("work", "personal"), ["work"], ["personal"])).toBe(false);
  // Another account of the plugin has this tool, not the one that may be used.
  expect(asks(router("personal"), ["work"], ["personal"])).toBe(true);
  // One that takes no account by name runs with what it may use, or asks for the only one there is.
  expect(asks({ type: "object" }, [], ["work"])).toBe(true);
  expect(asks({ type: "object" }, [], ["work", "personal"])).toBe(false);
  expect(asks({ type: "object" }, ["work"], ["personal"])).toBe(false);
});

test("what nobody waits for is told that the Home holds new work, before any word on the plugin", async () => {
  const workHeld = vi.fn(async () => true);
  const authority = new PluginAuthority({
    store: {} as OpensteerStore,
    settings: {
      settings: async () => [
        {
          pluginId: "app_test",
          access: "off",
          decision: "refuse",
          tools: { kind: "all" },
          askUnlisted: false,
          accountRules: [],
          refused: "Not allowed by Acme.",
        },
      ],
    } as unknown as PluginAgentStore,
    owner: async () => createId("user"),
    workHeld,
  });
  const ask = (operation: string, more: object = {}) =>
    authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation,
      plugin: "app_test",
      ...more,
    });
  const held = { allowed: false, reason: "home-held" };
  expect(await ask("background")).toEqual(held);
  expect(await ask("webhook")).toEqual(held);
  expect(await ask("prepareTools")).toEqual(held);
  expect(await ask("personWorkflow", { workflowRun: "wfr_one" })).toEqual(held);
  // It may start now, and the company's word on this plugin is what counts.
  workHeld.mockResolvedValue(false);
  expect(await ask("background", { workflowRun: "wfr_one" })).toEqual({
    allowed: false,
    reason: "plugin-target-unavailable",
    because: "Not allowed by Acme.",
  });
  // What the person looks at asks nothing of the hold.
  workHeld.mockClear();
  await ask("detail");
  expect(workHeld).not.toHaveBeenCalled();
});

test.each([
  ["begins", { allowed: false, reason: "home-held" }],
  ["ends", { allowed: true }],
] as const)("refuses no step for good when the company's hold %s meanwhile", async (what, said) => {
  const free = companyInForce({ rules: null });
  const held = companyInForce({ rules: null, suspended: true, held: "Acme's settings wait." });
  const [before, after] = what === "begins" ? [free, held] : [held, free];
  const company = { current: before };
  const authority = new PluginAuthority({
    store: {} as OpensteerStore,
    settings: {
      settings: async () => [
        {
          pluginId: "app_test",
          access: company.current === held ? "off" : "all",
          decision: company.current === held ? "refuse" : "allow",
          tools: { kind: "all" },
          accountRules: [],
          ...(company.current === held ? { refused: "Not now." } : {}),
        },
      ],
      database: {
        transaction: () => ({
          execute: async () =>
            company.current === held
              ? { execution: null, reason: "starter_changed" }
              : { execution: {}, mode: "full-access", threadId: null },
        }),
      },
    } as unknown as PluginAgentStore,
    owner: async () => createId("user"),
    company,
    // It is asked between the settings and the step, and the rules change right there.
    workHeld: async () => {
      const waits = company.current === held && what === "begins";
      company.current = after;
      return waits;
    },
  });
  expect(
    await authority.authorize({
      caller: "personal",
      mode: "automatic",
      operation: "background",
      plugin: "app_test",
      workflowRun: "run",
    }),
  ).toMatchObject(said);
});
