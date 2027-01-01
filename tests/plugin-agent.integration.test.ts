import { localToolPath } from "../apps/host/src/plugins/provider-names.js";
import { test, expect, vi } from "vitest";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  hiddenTargetMessage,
  RequestIdSchema,
  AgentOperationIdSchema,
  agentOperationHoldMs,
  requestOperationCallsMaxLength,
  type ToolScope,
  type RequestId,
} from "../packages/core/src/index.js";
import {
  AgentConnectionStore,
  settleOrphanedAgentOperations,
} from "../packages/database/src/index.js";
import { seedRetainedPackage } from "../packages/database/src/plugin-publication.test-support.js";
import { traceQueries } from "../apps/host/src/runtime/trace-queries.test-support.js";
import { OperationOutcomeUnknown } from "../apps/host/src/agent-work/agent-work-service.js";
import { hasUnfinishedPluginWorkflows } from "../apps/host/src/plugins/engine-storage.js";
import * as engineProcess from "../apps/host/src/plugins/engine-process.js";
import * as processNamespaces from "@opensteer/shared/processNamespace";
import {
  PluginExecutions,
  pluginInterruptedReason,
} from "../apps/host/src/plugins/plugin-executions.js";
import { pluginFixtureFiles } from "../scripts/plugin-engine/fixture.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  agentWork,
  answer,
  call,
  connect,
  connectedRun,
  crashEngine,
  createPluginExecutions,
  createPluginMcp,
  createPluginService,
  database,
  deadline,
  directory,
  discoverDocument,
  doorWorkflowRun,
  effects,
  events,
  expectRemoved,
  handlers,
  home,
  ownerContext,
  personal,
  plugin,
  program,
  readCall,
  record,
  records,
  registry,
  ruleFor,
  run,
  store,
  usePluginAgentHome,
  wired,
  workStop,
  writeCall,
} from "./plugin-agent.test-support.js";

usePluginAgentHome();

test("reads a 25-plugin page in constant statements and lists installed sandboxes while idle", async () => {
  const caller = await run("full-access");
  const list = async () => {
    const statements: string[] = [];
    const trace = traceQueries((statement) => statements.push(statement));
    try {
      const result = await call(caller, "opensteer_plugin_list", { query: "Fixture" });
      return { result, statements };
    } finally {
      trace.mockRestore();
    }
  };
  const single = await list();
  expect(single.result.plugins).toEqual([expect.objectContaining({ id: plugin, versionCount: 1 })]);
  const ids = Array.from({ length: 24 }, (_, index) => `list-budget-${index}`);
  try {
    for (const id of ids) {
      await seedRetainedPackage(database, {
        ownerId: personal.userId,
        id,
        name: `Fixture ${id}`,
        digest: "a".repeat(64),
      });
    }
    const full = await list();
    expect(full.result.plugins).toHaveLength(25);
    expect.soft(full.statements).toHaveLength(single.statements.length);
    const idleService = createPluginService(join(directory, "idle-list"));
    await idleService.start();
    const idleMcp = createPluginMcp(idleService);
    try {
      const idle = idleService.state();
      expect(idle.status).toBe("idle");
      const listed = await idleMcp.callTool(
        "token",
        "opensteer_plugin_list",
        { pluginId: plugin },
        { caller, operationKey: randomUUID() },
      );
      expect(listed).toMatchObject({
        plugins: [expect.objectContaining({ id: plugin, versionCount: 1, details: "load on use" })],
      });
      expect(idleService.state()).toEqual(idle);
    } finally {
      await idleMcp.close();
      await idleService.close();
    }
  } finally {
    await database.deleteFrom("plugins").where("id", "in", ids).execute();
  }
});
test.each(["trigger", "watch"] as const)(
  "%s programs discover/call/execute and resume pending, but cannot manage or request accounts",
  async (kind) => {
    const caller = await program(kind);
    expect(await call(caller, "plugin_search", { namespace: "fixture" })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ path: "tools.fixture.read" })]),
    });
    expect(await call(caller, "plugin_describe", { paths: ["tools.fixture.read"] })).toMatchObject({
      items: [expect.objectContaining({ path: "tools.fixture.read" })],
    });
    expect(
      await call(caller, "plugin_execute", {
        code: "return await tools.fixture.read({amount:3});",
      }),
    ).toMatchObject({ status: "completed", result: { execution: { value: 4 } } });
    const pending = await call(
      caller,
      "plugin_call",
      { calls: { path: "tools.fixture.reviewed", input: { amount: 4 } } },
      true,
    );
    expect(pending.status).toBe("pending");
    await answer(z.custom<RequestId>().parse(pending.requestId));
    expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject(
      { status: "completed" },
    );
    expect(await call(caller, "opensteer_plugin_list", {})).toHaveProperty("plugins");
    for (const [name, input] of [
      ["opensteer_plugin_install", { source: { kind: "catalog", catalogId: "fixture" } }],
      [
        "access_request",
        {
          ask: { kind: "plugin-account", pluginId: plugin, requirement: "service", scope: "user" },
          reason: "Read",
        },
      ],
    ] as const)
      await expect(call(caller, name, input)).rejects.toThrow();
  },
);
// Each combination gets fresh runs. Their execution bindings expire after one minute.
for (const decision of ["allow", "ask", "refuse"] as const)
  for (const tools of [
    { kind: "all" },
    { kind: "readOnly" },
    { kind: "selected", names: ["periodic"] },
  ] satisfies ToolScope[])
    test(`search, describe, calls and programs use the same plugin and agent tools (${decision}, ${tools.kind})`, async () => {
      const readers = await connectedRun(
        await connect("full-access", "read", plugin, true, undefined, ["read", "periodic"]),
      );
      const writers = await connectedRun(
        await connect("full-access", "read-write", plugin, true, undefined, ["periodic"]),
      );
      const all = await run("full-access");
      try {
        await ruleFor(plugin, decision, tools);
        for (const caller of [all, readers, writers]) {
          const paths = ["tools.fixture.read", "tools.fixture.periodic"];
          const lists = [
            await call(caller, "plugin_search", { namespace: "fixture" }),
            await call(caller, "plugin_describe", { paths }, true),
          ];
          for (const path of paths) {
            const read = path.endsWith(".read");
            const given = caller === all || (caller === readers ? read : !read);
            const allowed =
              given &&
              decision === "allow" &&
              (read ? tools.kind !== "selected" : tools.kind !== "readOnly");
            const detail = {
              decision,
              tools,
              caller: caller === all ? "all" : caller === readers ? "reader" : "writer",
              path,
            };
            for (const listing of lists) {
              const row = (
                listing.items as { path: string; blocked?: unknown }[] | undefined
              )?.find((row) => row.path === path);
              const blocked = (listing.namespaces as { blocked?: unknown }[] | undefined)?.[0]
                ?.blocked;
              expect(
                !!row && !row.blocked && !blocked,
                JSON.stringify({ ...detail, listing }),
              ).toBe(allowed);
            }
            const input = read ? { amount: 10 } : {};
            const direct = await call(caller, "plugin_call", { calls: { path, input } }, true);
            const program = await call(
              caller,
              "plugin_execute",
              { code: `return await ${path}(${JSON.stringify(input)});` },
              true,
            );
            const value = read ? 11 : "ran";
            for (const result of [direct, program]) {
              expect(
                JSON.stringify(result).includes(`"value":${JSON.stringify(value)}`),
                JSON.stringify({ ...detail, result }),
              ).toBe(allowed);
            }
          }
          await store.assertActiveGrant(caller.claims);
        }
      } finally {
        await ruleFor(plugin, "allow", { kind: "all" });
      }
    }, 60_000);
// A program meets the person's rule at each tool call it makes, as plugin_call does before it starts.
test("a program's own tool call asks, refuses or runs by the plugin's rule, for every caller", async () => {
  const callers = {
    task: () => run("full-access"),
    child: () => run("full-access", true),
    automation: () => program("trigger", "full-access"),
  };
  const asks = async () =>
    (await store.requests.waitingOnUserPage({ userId: personal.userId, limit: 50 })).requests
      .map((row) => row.request.command)
      .filter((part) => part?.type === "access.set");
  try {
    for (const decision of ["allow", "ask", "refuse"] as const)
      for (const [name, caller] of Object.entries(callers)) {
        await ruleFor(plugin, decision, { kind: "all" });
        const result = await call(
          await caller(),
          "plugin_execute",
          { code: "return await tools.fixture.read({amount: 1});" },
          true,
        );
        const detail = JSON.stringify({ decision, name, result }).slice(0, 800);
        expect(JSON.stringify(result).includes('"value":2'), detail).toBe(decision === "allow");
        // Nobody watches an automation's own program, so it is refused instead, and told so.
        const alone = name === "automation";
        expect(await asks(), detail).toHaveLength(decision === "ask" && !alone ? 1 : 0);
        expect(JSON.stringify(result).includes("nobody is there to ask"), detail).toBe(
          decision === "ask" && alone,
        );
        // Settings answering Allow settles the waiting card.
        await ruleFor(plugin, "allow", { kind: "all" });
        expect(await asks(), detail).toEqual([]);
      }
  } finally {
    await ruleFor(plugin, "allow", { kind: "all" });
  }
}, 120_000);
test("renaming a query never adds it to a specific selection", async ({ onTestFinished }) => {
  const name = "Renamed";
  const first = await wired.service.install(
    {
      kind: "files",
      files: pluginFixtureFiles(1),
      name,
      publication: await home.publication(name),
    },
    ownerContext,
  );
  if (first.status !== "installed") throw new Error("Install failed");
  const { id, slug } = first.plugin;
  onTestFinished(async () => {
    await wired.service.remove({ plugin: id }, ownerContext);
  });
  await ruleFor(id, "allow", { kind: "selected", names: ["read"] });
  const files = pluginFixtureFiles(2).map((file) =>
    file.path === "index.ts"
      ? { ...file, content: file.content.replace("read: query", "renamed: query") }
      : file,
  );
  const second = await wired.service.install(
    { kind: "files", files, publication: await home.publication(name, id) },
    ownerContext,
  );
  expect(second.status).toBe("installed");
  const caller = await run("full-access");
  const renamed = () =>
    call(
      caller,
      "plugin_call",
      { calls: { path: `tools.${slug}.renamed`, input: { amount: 50 } } },
      true,
    );
  expect(JSON.stringify(await renamed())).not.toContain('"value":52');
  for (const kind of ["readOnly", "all"] as const) {
    await ruleFor(id, "allow", { kind });
    expect(JSON.stringify(await renamed())).toContain('"value":52');
  }
}, 60000);
test("a narrower tool list stops the next dispatch and hides saved results, including a suspended invocation", async () => {
  const caller = await run("full-access");
  const suspended = await run();
  const saved = await call(caller, "plugin_call", readCall);
  const pending = await call(suspended, "plugin_call", writeCall);
  await answer(RequestIdSchema.parse(pending.requestId));
  const before = effects;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  wired.authorizationWait = async (input) => {
    if (input.operation === "callTool" && input.tool === "periodic") {
      entered.resolve();
      await release.promise;
    }
  };
  const work = call(
    caller,
    "plugin_execute",
    { code: "await tools.fixture.read({amount:1}); return await tools.fixture.periodic({});" },
    true,
  );
  try {
    await deadline(entered.promise, "The second call did not reach the engine");
    await ruleFor(plugin, "allow", { kind: "selected", names: ["wait"] });
    release.resolve();
    expect(JSON.stringify(await work)).not.toContain('"ran"');
    expect(
      await call(caller, "plugin_resume", { executionId: saved.executionId }),
    ).not.toHaveProperty("result");
    const resumed = await call(
      suspended,
      "plugin_resume",
      { executionId: pending.executionId },
      true,
    );
    expect(JSON.stringify(resumed)).not.toContain('"value":8');
    expect(effects).toBe(before);
  } finally {
    release.resolve();
    wired.authorizationWait = undefined;
    await ruleFor(plugin, "allow", { kind: "all" });
  }
}, 60_000);
test("a Run reads hidden and missing plugins alike", async () => {
  const uninstalled = "app_uninstalled";
  const connection = await connect("full-access", "read", uninstalled, true);
  const caller = await connectedRun(connection);
  const read = (pluginId: string) =>
    wired.mcp.callToolResult(
      "token",
      "plugin_resources",
      { pluginId, resource: "workflows" },
      {
        caller,
        operationKey: randomUUID(),
      },
    );
  const missing = await read(uninstalled);
  expect(await read(plugin)).toEqual(missing);
  expect(await read("app_never_granted")).toEqual(missing);
  const error = { code: "not_found", message: hiddenTargetMessage, next: null };
  expect(missing).toEqual({
    isError: true,
    structuredContent: { error },
    content: [{ type: "text", text: JSON.stringify({ error }) }],
  });
  for (const app of ["fixture", "missing"]) {
    const skills = await call(caller, "plugin_skills", { app }, true);
    expect(skills).toEqual({ error });
  }
});
test("connected discovery reads published data without running a plugin's linked-account loaders", async () => {
  const source = pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content: file.content
            .replace("number }", "number, dynamicSkills }")
            .replace(
              "}, { tools: router({",
              `}, async (ctx) => {
              await ctx.fetch("https://api.fixture.invalid/discover-definition", { method: "POST" });
              return { dynamicSkills: dynamicSkills({ list: async () => {
                await ctx.fetch("https://api.fixture.invalid/discover-skills", { method: "POST" });
                return [];
              } }), tools: router({`,
            )
            .replace("}) });", "}) }; });"),
        },
  );
  const installed = await wired.service.install(
    {
      kind: "files",
      name: "Discovery fixture",
      files: source,
      publication: await home.publication("Discovery fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
  const { id, slug } = installed.plugin;
  try {
    const target = { plugin: id, requirement: "service", scope: "user" as const };
    const account = await wired.service.createApiKeyAccount(
      {
        provider: installed.plugin.requirements.accounts.service!.provider,
        method: "key",
        fields: { token: "fixture-discovery-key" },
      },
      ownerContext,
    );
    const consent = await wired.service.reviewAccountLink(target, ownerContext);
    const { sql } = await import("kysely");
    await sql`insert into plugin_engine.opensteer_account_links (app, requirement, scope, account, consent)
      values (${id}, ${target.requirement}, ${target.scope}, ${account.id}, ${canonicalJson(consent)})`.execute(
      database,
    );
    const caller = await connect("approval-required", "read-write", id);
    const namespace = localToolPath(slug);
    const before = await call(caller, "discover", { id: namespace });
    for (const resource of ["schedules", "workflows"] as const) {
      expect(
        await handlers.handlers().plugin_resources!({
          caller,
          input: { resource, pluginId: id },
          operationKey: randomUUID(),
        }),
      ).toMatchObject({ definitions: null });
    }
    expect(
      z
        .array(z.object({ kind: z.string() }))
        .parse(before.items)
        .filter(({ kind }) => kind === "tool"),
    ).toEqual([]);
    expect(wired.discoveryWrites).toEqual([]);
    await call(await run(), "plugin_describe", { paths: [`tools[${JSON.stringify(slug)}].read`] });
    expect(wired.discoveryWrites).toContainEqual({ path: "/discover-definition", method: "POST" });
    wired.discoveryWrites = [];
    const path = `tools[${JSON.stringify(slug)}].read`;
    expect(await call(caller, "discover", { id: namespace })).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: path, input: expect.any(String) }),
      ]),
    });
    expect(await call(caller, "discover", { id: path })).toMatchObject({
      item: { id: path, signature: expect.any(String) },
    });
    const doc = await discoverDocument(caller, slug, "demo");
    expect(doc).toMatchObject({ revision: expect.any(String) });
    expect(doc).toBeDefined();
    expect(await call(caller, "discover", { id: doc!.id })).toMatchObject({
      item: {
        text: expect.stringContaining("Fixture instructions."),
        untrusted: true,
        revision: doc!.revision,
      },
    });
    for (const resource of ["schedules", "workflows"] as const)
      expect(await call(caller, "plugin_resources", { resource, pluginId: id })).toMatchObject({
        definitions: null,
      });
    expect(wired.discoveryWrites).toEqual([]);
    expect(
      await call(caller, "plugin_resources", { resource: "webhooks", pluginId: id }, true),
    ).toEqual({ webhooks: [] });
    // Reading opened no work of the agent's.
    expect(
      await database
        .selectFrom("agentWork")
        .select("connectionId")
        .where("connectionId", "=", caller.connectionId)
        .execute(),
    ).toEqual([]);
    expect(await call(await run(), "plugin_skills", { app: slug, name: "demo" })).toMatchObject({
      content: expect.stringContaining("Fixture instructions."),
    });
    expect(wired.discoveryWrites).toContainEqual({ path: "/discover-skills", method: "POST" });
  } finally {
    await wired.service.remove({ plugin: id }, ownerContext);
    wired.discoveryWrites = [];
  }
});
test("connected plugin discovery and calls enforce the selected installation and read/write access", async () => {
  const reader = await connect("full-access", "read");
  const unshared = await connect("full-access", "read-write", "app_uninstalled");
  const hidden = await call(unshared, "discover", { id: "tools.fixture" }, true);
  expect(hidden).toMatchObject({ error: { code: "not_found", next: null } });
  expect(JSON.stringify(hidden)).toBe(
    JSON.stringify(await call(unshared, "discover", { id: "tools.missing" }, true)),
  );
  await expectRemoved(unshared, "opensteer_plugin_list", {});
  await expect(call(unshared, "plugin_call", readCall)).rejects.toMatchObject({
    message: "Plugin tool is unavailable to this caller.",
  });
  const absent = { error: { code: "not_found", message: hiddenTargetMessage, next: null } };
  for (const namespace of ["tools.fixture", "tools.missing"]) {
    expect(
      await call(
        unshared,
        "plugin_call",
        {
          calls: { path: `${namespace}.read`, input: readCall.calls.input },
        },
        true,
      ),
    ).toEqual(absent);
    expect(await call(unshared, "plugin_execute", { namespace, code: "return 1;" }, true)).toEqual(
      absent,
    );
  }
  const found = await call(reader, "discover", { id: "tools.fixture" });
  const items = found.items as { id: string; input?: string }[];
  expect(items.find(({ id }) => id === "tools.fixture.read")).toHaveProperty("input");
  // A write the read grant does not hold is outside it: left out of the listing, and asked by id
  // it reads exactly like a tool that does not exist.
  expect(items.find(({ id }) => id === "tools.fixture.reviewed")).toBeUndefined();
  expect(
    JSON.stringify(await call(reader, "discover", { id: "tools.fixture.reviewed" }, true)),
  ).toBe(JSON.stringify(await call(reader, "discover", { id: "tools.fixture.missing" }, true)));
  const before = effects;
  await expect(call(reader, "plugin_call", writeCall)).rejects.toMatchObject({
    message: "Plugin tool is unavailable to this caller.",
  });
  await expect(
    call(reader, "plugin_execute", { namespace: "tools.fixture", code: "return 1;" }),
  ).rejects.toThrow();
  expect(effects).toBe(before);
  // Direct work belongs to the agent, in no task.
  const read = await call(reader, "plugin_call", readCall);
  expect(read).toMatchObject({
    operationId: expect.any(String),
    status: "completed",
    result: { execution: { value: { ok: true, value: 2 } } },
  });
  expect(read).not.toHaveProperty("taskId");
  const writer = await connect("full-access", "read-write");
  const send = wired.service.call;
  const submission = vi
    .spyOn(wired.service, "call")
    .mockImplementationOnce(async (input, ...args) => {
      expect(input.executionId).toEqual(expect.any(String));
      expect(await records.execution(input.executionId!)).toMatchObject({
        connectionId: writer.connectionId,
        originatingConnectionId: writer.connectionId,
        admittedGrantRevision: writer.grantRevision,
        admittedAccessMode: "full-access",
        state: "running",
      });
      return send(input, ...args);
    });
  try {
    expect(await call(writer, "plugin_call", writeCall)).toMatchObject({ status: "completed" });
    expect(submission).toHaveBeenCalledOnce();
  } finally {
    submission.mockRestore();
  }
  expect(effects).toBe(before + 1);
  expect(
    await call(writer, "plugin_execute", {
      namespace: "tools.fixture",
      code: "return await tools.fixture.read({amount: 5});",
    }),
  ).toMatchObject({
    operationId: expect.any(String),
    status: "completed",
  });
  await expect(
    call(writer, "opensteer_plugin_install", { source: { kind: "catalog", catalogId: "fixture" } }),
  ).rejects.toThrow();
  await expect(
    call(writer, "access_request", {
      ask: { kind: "plugin-account", pluginId: plugin, requirement: "service", scope: "user" },
      reason: "Read",
    }),
  ).rejects.toThrow();
});
test("a connected plugin write waits for the installed plugin and resumes its operation once", async () => {
  const writer = await connect("full-access", "everything");
  const all = { kind: "all" } as const;
  await ruleFor(plugin, "ask", all);
  const before = effects;
  const request = await wired.mcp.callToolResult("token", "plugin_call", writeCall, {
    caller: writer,
    operationKey: randomUUID(),
    hold: false,
  });
  const pending = record.parse(request.structuredContent);
  expect(pending).toMatchObject({ status: "pending", operationId: expect.any(String) });
  const id = RequestIdSchema.parse(pending.requestId);
  expect((await store.requests.get(id))?.command).toMatchObject({
    type: "access.set",
    command: {
      change: {
        kind: "plugin",
        pluginId: plugin,
        source: { kind: "plugin" },
        rule: "allow",
      },
    },
  });
  expect(effects).toBe(before);
  await ruleFor(plugin, "allow", all);
  expect((await store.requests.get(id))?.status).toBe("fulfilled");
  const resume = () =>
    call(writer, "plugin_call", { ...writeCall, operationId: pending.operationId });
  expect(await resume()).toMatchObject({ status: "completed", operationId: pending.operationId });
  expect(await resume()).toMatchObject({ status: "completed", operationId: pending.operationId });
  expect(effects).toBe(before + 1);
});
test("a connected plugin write is reviewed once, can be declined, and records the exact call", async () => {
  const writer = await connect("approval-required", "read-write");
  const before = effects;
  const invoke = (key: string) =>
    call(writer, "plugin_call", { ...writeCall, reason: "My reason" }, false, key);
  const reply = async (pending: Record<string, unknown>, decision: "allow" | "deny") => {
    const requestId = RequestIdSchema.parse(pending.requestId);
    expect(await store.requests.get(requestId)).toMatchObject({
      presentation: { title: "Let “External” change Fixture?" },
      agentOperation: {
        calls: JSON.stringify({ calls: { input: { amount: 7 }, path: "tools.fixture.reviewed" } }),
        agentReason: "My reason",
      },
    });
    await agentWork.respond({
      requestId,
      expectedRevision: (await store.requests.revision(requestId))!,
      resolvedBy: personal.userId,
      response: { kind: "form", answers: { decision: [decision] } },
    });
  };
  const pending = await invoke("plugin-allow");
  expect(pending).toMatchObject({
    status: "pending",
    operationId: expect.any(String),
    next: expect.stringContaining(
      "Call plugin_call again with the same arguments and the returned operationId",
    ),
  });
  expect(pending).not.toHaveProperty("executionId");
  expect(effects).toBe(before);
  const state = await call(writer, "opensteer_state", { area: "requests" });
  const listed = z
    .object({ requests: z.array(z.object({ request: record })) })
    .parse(state.view)
    .requests.find(({ request }) => request.id === pending.requestId);
  expect(listed?.request).toMatchObject({
    id: pending.requestId,
    status: "pending",
    reason: "My reason",
  });
  expect(listed?.request).not.toHaveProperty("question");
  for (const field of ["callId", "payload", "presentation", "settlement", "agentOperation"])
    expect(listed!.request).not.toHaveProperty(field);
  expect(JSON.stringify(listed)).not.toContain("tools.fixture.reviewed");
  await reply(pending, "allow");
  const done = await invoke("plugin-allow");
  expect(done).toMatchObject({
    status: "completed",
    operationId: pending.operationId,
    result: { execution: { value: { ok: true, value: 8 } } },
  });
  expect(await invoke("plugin-allow")).toEqual(done);
  expect(effects).toBe(before + 1);
  const refused = await invoke("plugin-deny");
  await reply(refused, "deny");
  await expect(invoke("plugin-deny")).rejects.toMatchObject({
    cause: { reason: "person-declined" },
    receipt: { status: "refused", operationId: refused.operationId },
  });
  expect(effects).toBe(before + 1);
  expect(
    await database
      .selectFrom("requests")
      .select("kind")
      .where("originatingConnectionId", "=", writer.connectionId)
      .execute(),
  ).toEqual([{ kind: "person.question" }, { kind: "person.question" }]);
});
test("Home start-up settles a connected agent's own plugin run left waiting on the person, and ends its ask", async () => {
  const reader = await connect("full-access", "read");
  const pending = await call(reader, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "Left waiting" } },
  });
  expect(pending).toMatchObject({ status: "pending", executionId: expect.any(String) });
  const id = z.string().parse(pending.executionId);
  const requestId = RequestIdSchema.parse(pending.requestId);
  // The agent's own run, in no task, waiting on the person's answer.
  expect(await records.execution(id)).toMatchObject({
    state: "waiting",
    threadId: null,
    originatingConnectionId: reader.connectionId,
    requestId,
  });
  // The Home restarts: the new process settles what the last one left unfinished.
  const replacement = createPluginService();
  const recovered = createPluginExecutions(replacement);
  try {
    await recovered.recover();
    expect(await records.execution(id)).toMatchObject({
      state: "interrupted",
      reason: pluginInterruptedReason,
    });
    expect(await store.requests.get(requestId)).toMatchObject({
      status: "cancelled",
      cancellationReason: "plugin-interrupted",
    });
  } finally {
    await recovered.close();
    await replacement.close();
  }
});
test("a connected plugin input Request continues the reviewed execution", async () => {
  const reader = await connect("full-access", "read");
  const input = { calls: { path: "tools.fixture.input", input: { label: "one" } } };
  const pending = await call(reader, "plugin_call", input);
  expect(pending).toMatchObject({
    status: "pending",
    executionId: expect.any(String),
    operationId: expect.any(String),
  });
  const id = RequestIdSchema.parse(pending.requestId);
  expect(await store.requests.get(id)).toMatchObject({
    kind: "plugin.input",
    presentation: { title: expect.stringMatching(/ needs your input$/) },
  });
  const args = { executionId: pending.executionId };
  const next = expect.stringContaining(`Call plugin_resume(${JSON.stringify(args)})`);
  expect(pending).toMatchObject({ next });
  expect(
    await call(reader, "plugin_call", { ...input, operationId: pending.operationId }),
  ).toMatchObject({
    ...args,
    operationId: pending.operationId,
    status: "pending",
    requestId: id,
    next,
  });

  const stranger = await connect("full-access", "read");
  const lookup = (executionId: string) =>
    wired.mcp.callToolResult(
      "token",
      "plugin_resume",
      { ...args, executionId },
      {
        operationKey: randomUUID(),
        caller: stranger,
      },
    );
  const hidden = await lookup(String(pending.executionId));
  const missing = await lookup(randomUUID());
  expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing));
  expect(hidden).toMatchObject({
    isError: true,
    structuredContent: {
      error: { code: "not_found", message: hiddenTargetMessage, next: null },
    },
  });

  const resume = () => call(reader, "plugin_resume", args, false, "plugin-resume");
  const resumeWhilePending = async (settle?: () => Promise<unknown>) => {
    const waiting = Promise.withResolvers<void>();
    const get = store.requests.get.bind(store.requests);
    const read = vi.spyOn(store.requests, "get").mockImplementationOnce(async (requestId) => {
      const request = await get(requestId);
      expect(request?.status).toBe("pending");
      waiting.resolve();
      return request;
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const result = resume();
      await Promise.race([
        waiting.promise,
        result.then(() => {
          throw new Error("Resume returned before reading the Request");
        }),
      ]);
      let returned = false;
      void result.then(
        () => {
          returned = true;
        },
        () => {
          returned = true;
        },
      );
      await vi.advanceTimersByTimeAsync(agentOperationHoldMs - 1);
      expect(returned).toBe(false);
      await settle?.();
      await vi.advanceTimersByTimeAsync(1);
      return await result;
    } finally {
      read.mockRestore();
      vi.useRealTimers();
    }
  };
  const stillPending = await resumeWhilePending();
  expect(stillPending).toMatchObject({
    ...args,
    status: "pending",
    requestId: id,
    next,
  });
  expect(stillPending).not.toHaveProperty("operationId");
  const done = await resumeWhilePending(() => answer(id, true, { name: "Alice" }));
  expect(done).toMatchObject({
    status: "completed",
    executionId: pending.executionId,
    result: { execution: { value: { ok: true } } },
  });
  expect(await call(reader, "plugin_resume", args, false, "plugin-resume")).toEqual(done);
});
test("a connected plugin script allows the reviewable text limit and returns approval guidance", async () => {
  const writer = await connect("approval-required", "read-write");
  const code = "return 1;".padEnd(requestOperationCallsMaxLength, " ");
  const input = { namespace: "tools.fixture", code };
  await expect(
    call(writer, "plugin_execute", { ...input, code: code + " " }),
  ).rejects.toMatchObject({
    code: "bad_request",
    message: "Use at most 18,956 characters per connected plugin operation.",
  });
  const pending = await call(writer, "plugin_execute", input);
  expect(pending).toMatchObject({
    status: "pending",
    operationId: expect.any(String),
    next: expect.stringContaining(
      "Call plugin_execute again with the same arguments and the returned operationId",
    ),
  });
  expect(pending).not.toHaveProperty("executionId");
});
test("a connected plugin call counts its exact canonical JSON toward the 18,956 limit", async () => {
  const writer = await connect("approval-required", "read-write");
  const input = (padding: string) => ({
    calls: { ...writeCall.calls, input: { amount: 7, padding } },
  });
  const padding = "".padEnd(18_956 - canonicalJson(input("💡")).length, "x") + "💡";
  const exact = input(padding);
  const calls = canonicalJson(exact);
  expect(calls).toHaveLength(18_956);
  const rejectedKey = "over-limit-plugin-call";
  await expect(
    call(writer, "plugin_call", input(padding + "x"), false, rejectedKey),
  ).rejects.toMatchObject({
    code: "bad_request",
    message: "Use at most 18,956 characters per connected plugin operation.",
  });
  expect(
    await database
      .selectFrom("agentOperations")
      .select("id")
      .where("connectionId", "=", writer.connectionId)
      .where("operationKey", "=", rejectedKey)
      .executeTakeFirst(),
  ).toBeUndefined();
  const pending = await call(writer, "plugin_call", exact);
  expect(pending.status).toBe("pending");
  expect(await store.requests.get(RequestIdSchema.parse(pending.requestId))).toMatchObject({
    agentOperation: { calls },
    presentation: { detail: expect.stringContaining(calls), detailFormat: "plain" },
  });
});
test("a grant version change between approval and plugin dispatch prevents the write", async () => {
  const caller = await connect("full-access", "read-write");
  const before = effects;
  const atDispatch = Promise.withResolvers<void>();
  const continueDispatch = Promise.withResolvers<void>();
  wired.authorizationWait = async (input) => {
    if (input.operation === "callTool" && input.tool === "reviewed") {
      atDispatch.resolve();
      await continueDispatch.promise;
    }
  };
  const work = call(caller, "plugin_call", writeCall);
  const settled = work.catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        atDispatch.promise,
        work.then(() => {
          throw new Error("Plugin call did not reach dispatch");
        }),
      ]),
      "Plugin call did not reach dispatch",
    );
    await database
      .updateTable("agentConnections")
      .set({ grantRevision: caller.grantRevision + 1 })
      .where("id", "=", caller.connectionId)
      .execute();
    continueDispatch.resolve();
    await settled;
    expect(effects).toBe(before);
  } finally {
    continueDispatch.resolve();
    wired.authorizationWait = undefined;
    await settled;
  }
});
function disconnectPlugins(owner: PluginExecutions) {
  return store.driveConnectionCleanups({
    stopper: {
      async stop(attempt, cleanup) {
        if (attempt.kind === "plugin")
          return owner.stopConnectionExecution(attempt.id, cleanup.connectionId);
      },
    },
  });
}
test("Disconnect settles a plugin reservation the old Home never sent to its engine", async () => {
  const caller = await connect("full-access", "read-write");
  const connections = new AgentConnectionStore(database);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = wired.service;
  const send = original.call.bind(original);
  const before = effects;
  const waiting = vi.spyOn(original, "call").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return send(...args);
  });
  const work = call(caller, "plugin_call", writeCall).catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        entered.promise,
        work.then(() => {
          throw new Error("Plugin call ended before its reservation");
        }),
      ]),
      "Plugin reservation did not reach its readiness wait",
    );
    const row = await database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("connectionId", "=", caller.connectionId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      state: "running",
      engineUnsent: true,
      engineProcess: null,
      terminalEvidenceAt: null,
    });
    await original.close();
    expect(original.state().status).toBe("stopped");
    const replacement = createPluginService();
    const recovered = createPluginExecutions(replacement);
    try {
      await recovered.recover();
      await settleOrphanedAgentOperations(database, new Set());
      await connections.revoke(caller.userId, caller.connectionId);
      expect(await disconnectPlugins(recovered)).toMatchObject({
        settled: expect.arrayContaining([caller.connectionId]),
        failures: [],
      });
      const connection = (await connections.list(caller.userId, { includeRevoked: true })).find(
        ({ id }) => id === caller.connectionId,
      );
      expect(connection).toMatchObject({ state: "stopped", lastActionUncertain: false });
      expect(
        await database
          .selectFrom("agentOperations")
          .select(["state", "contactLostAt"])
          .where("connectionId", "=", caller.connectionId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "failed", contactLostAt: null });
      expect(await records.execution(row.id)).toMatchObject({
        state: "cancelled",
        reason: "The plugin call never left the Home.",
        terminalEvidenceAt: expect.any(Date),
        contactLostAt: null,
      });
      expect(effects).toBe(before);
    } finally {
      await recovered.close();
      await replacement.close();
    }
  } finally {
    release.resolve();
    waiting.mockRestore();
    await work;
    if (original.state().status === "stopped") {
      await wired.mcp.close();
      await wired.executions.close();
      wired.service = createPluginService();
      wired.executions = createPluginExecutions(wired.service);
      wired.mcp = createPluginMcp();
    }
  }
});
test("Disconnect settles after the same Mac reboots and keeps unverified plugin engines outstanding", async () => {
  const connections = new AgentConnectionStore(database);
  const attempts = await Promise.all(
    [
      { machineId: "this Mac", proof: true },
      { machineId: "another Mac", proof: false },
      { machineId: undefined, proof: false },
      { legacy: true, proof: false },
    ].map(async ({ machineId, legacy, proof }) => {
      const caller = await connect("full-access", "read-write");
      const id = randomUUID();
      // The agent's own run, in no task.
      await records.insert({
        id,
        ownerUserId: caller.userId,
        threadId: null,
        originatingConnectionId: caller.connectionId,
        runId: null,
        occurrenceId: null,
        watchActivationId: null,
        connectionId: caller.connectionId,
        admittedGrantRevision: caller.grantRevision,
        admittedAccessMode: caller.accessMode,
        caller: caller.key,
        mode: "automatic",
        state: "running",
        requestId: null,
        interactionId: null,
        handoff: false,
        result: null,
        reason: null,
        ...(legacy
          ? {}
          : {
              engineProcess: {
                namespace: "previous boot",
                launchId: randomUUID(),
                pid: process.pid,
                ...(machineId ? { machineId } : {}),
              },
            }),
      });
      return { caller, id, proof };
    }),
  );
  const namespace = vi.spyOn(processNamespaces, "processNamespace").mockResolvedValue("this boot");
  const machine = vi.spyOn(engineProcess, "engineProcessMachineId").mockResolvedValue(null);
  const unidentified = createPluginService();
  const unidentifiedHome = createPluginExecutions(unidentified);
  const replacement = createPluginService();
  const recovered = createPluginExecutions(replacement);
  try {
    await unidentifiedHome.recover();
    for (const { caller } of attempts) await connections.revoke(caller.userId, caller.connectionId);
    expect(await disconnectPlugins(unidentifiedHome)).toMatchObject({ failures: [], settled: [] });
    for (const { id } of attempts)
      expect(await records.execution(id)).toMatchObject({ terminalEvidenceAt: null });

    machine.mockResolvedValue("this Mac");
    const cleanup = await disconnectPlugins(recovered);
    expect(cleanup.failures).toEqual([]);
    const states = await connections.list(personal.userId, { includeRevoked: true });
    for (const { caller, id, proof } of attempts) {
      const connection = states.find((state) => state.id === caller.connectionId);
      expect(connection).toMatchObject({
        state: proof ? "stopped" : "stopping",
        lastActionUncertain: true,
      });
      expect(await records.execution(id)).toMatchObject({
        state: "interrupted",
        terminalEvidenceAt: proof ? expect.any(Date) : null,
        contactLostAt: expect.any(Date),
      });
    }
  } finally {
    namespace.mockRestore();
    machine.mockRestore();
    await unidentifiedHome.close();
    await unidentified.close();
    await recovered.close();
    await replacement.close();
    await database
      .deleteFrom("pluginExecutions")
      .where(
        "id",
        "in",
        attempts.map(({ id }) => id),
      )
      .execute();
  }
});
test("a write sent to an engine that outlives its Home stays open until that engine has ended", async () => {
  const caller = await connect("full-access", "read-write");
  const { pid } = await wired.service.health({}, ownerContext);
  const connections = new AgentConnectionStore(database);
  const connection = async () =>
    (await connections.list(caller.userId, { includeRevoked: true })).find(
      ({ id }) => id === caller.connectionId,
    );
  const written = Promise.withResolvers<void>();
  // The provider took the write and holds its answer.
  wired.effectObserved = written.resolve;
  const before = effects;
  const observed = call(caller, "plugin_call", writeCall).catch((error: unknown) => error);
  // The next Home on the same data. The last one's engine still runs, and it knows only its rows.
  const next = createPluginService();
  const recovered = createPluginExecutions(next);
  try {
    await deadline(
      Promise.race([
        written.promise,
        observed.then((result) => {
          throw new Error("Plugin ended before its provider write", { cause: result });
        }),
      ]),
      "Plugin did not reach its provider",
    );
    const row = await database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("connectionId", "=", caller.connectionId)
      .executeTakeFirstOrThrow();
    expect(row.engineProcess).toMatchObject({ pid });
    await recovered.recover();
    await connections.revoke(caller.userId, caller.connectionId);
    expect(await disconnectPlugins(recovered)).toMatchObject({ failures: [] });
    expect(await connection()).toMatchObject({ state: "stopping" });
    expect(await records.execution(row.id)).toMatchObject({ terminalEvidenceAt: null });

    crashEngine(pid);
    await deadline(observed, "Plugin did not report contact loss");
    await vi.waitFor(
      async () => {
        expect(await disconnectPlugins(recovered)).toMatchObject({ failures: [] });
        expect(await connection()).toMatchObject({ state: "stopped", lastActionUncertain: true });
      },
      { timeout: 15_000, interval: 250 },
    );
    expect(await records.execution(row.id)).toMatchObject({
      state: "interrupted",
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: expect.any(Date),
    });
    expect(effects).toBe(before + 1);
  } finally {
    wired.effectObserved = undefined;
    await recovered.close();
    await next.close();
  }
});
test("Disconnect waits for an exited plugin engine's Home callback and recovers the witness after restart", async () => {
  const caller = await connect("full-access", "read-write");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const health = await wired.service.health({}, ownerContext);
  const connections = new AgentConnectionStore(database);
  const state = async () =>
    (await connections.list(caller.userId, { includeRevoked: true })).find(
      ({ id }) => id === caller.connectionId,
    );
  wired.authorizationWait = async (input) => {
    if (input.operation !== "callTool" || input.tool !== "reviewed") return;
    entered.resolve();
    await release.promise;
  };
  const work = call(caller, "plugin_call", writeCall);
  const observed = work.catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        entered.promise,
        observed.then((result) => {
          throw new Error("Plugin ended before its callback", { cause: result });
        }),
      ]),
      "Plugin did not reach its Home callback",
    );
    const row = await database
      .selectFrom("pluginExecutions")
      .selectAll()
      .where("connectionId", "=", caller.connectionId)
      .executeTakeFirstOrThrow();
    expect(row.engineUnsent).toBeNull();
    expect(row.engineProcess).toMatchObject({
      pid: health.pid,
      namespace: expect.any(String),
      launchId: expect.any(String),
    });
    crashEngine(health.pid);
    await expect(deadline(observed, "Plugin did not report contact loss")).resolves.toMatchObject({
      status: "unknown",
    });
    const replacement = await wired.service.health({}, ownerContext);
    expect(replacement.pid).not.toBe(health.pid);
    expect(
      await engineProcess.engineProcessGroupGone(row.engineProcess!, row.engineProcess!.namespace),
    ).toBe(true);
    await connections.revoke(caller.userId, caller.connectionId);
    const cleanup = (owner: PluginExecutions) =>
      store.driveConnectionCleanups({
        stopper: {
          stopDirectOperation: (attempt) => agentWork.stopDirectOperation(attempt.id),
          async stop(attempt, cleanup) {
            if (attempt.kind === "plugin")
              return owner.stopConnectionExecution(attempt.id, cleanup.connectionId);
          },
        },
      });
    expect((await cleanup(wired.executions)).failures).toEqual([]);
    expect(await state()).toMatchObject({ state: "stopping" });
    expect(await records.execution(row.id)).toMatchObject({ terminalEvidenceAt: null });

    release.resolve();
    await workStop;
    await agentWork.drain();
    await wired.executions.settled();
    await wired.mcp.close();
    await wired.service.close();
    await wired.executions.close();
    wired.service = createPluginService();
    wired.executions = createPluginExecutions(wired.service);
    wired.mcp = createPluginMcp();
    await wired.executions.recover();
    expect((await cleanup(wired.executions)).failures).toEqual([]);
    expect(await state()).toMatchObject({ state: "stopped", lastActionUncertain: true });
    expect(await records.execution(row.id)).toMatchObject({
      state: "interrupted",
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: expect.any(Date),
    });
  } finally {
    release.resolve();
    wired.authorizationWait = undefined;
    await observed;
  }
});
test("a lost plugin reply after a provider write settles the first call and its replay as unknown", async () => {
  const caller = await connect("full-access", "read-write");
  const health = await wired.service.health({}, ownerContext);
  const entered = Promise.withResolvers<void>();
  const restarted = Promise.withResolvers<void>();
  const restarting = () => {
    void wired.executions.recover().then(() => restarted.resolve(), restarted.reject);
  };
  events.once("restarting", restarting);
  wired.effectObserved = entered.resolve;
  const before = effects;
  const key = randomUUID();
  const work = call(caller, "plugin_call", writeCall, false, key);
  const observed = work.catch((error: unknown) => error);
  try {
    await deadline(
      Promise.race([
        entered.promise,
        observed.then((result) => {
          throw new Error("Plugin ended before its provider write", { cause: result });
        }),
      ]),
      "Plugin did not reach its provider",
    );
    crashEngine(health.pid);
    const first = await deadline(observed, "Plugin did not return an unknown receipt");
    expect(first).toMatchObject({
      status: "unknown",
      operationId: expect.any(String),
      next: expect.stringMatching(/check/i),
    });
    expect(first).not.toHaveProperty("result");
    expect(first).not.toHaveProperty("taskId");
    await deadline(restarted.promise, "Engine loss did not recover executions");
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "resultSummary"])
        .where("id", "=", AgentOperationIdSchema.parse(record.parse(first).operationId))
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "unknown", resultSummary: null });
    expect(
      await database
        .selectFrom("pluginExecutions")
        .select(["state", "result"])
        .where("connectionId", "=", caller.connectionId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "interrupted", result: null });
    expect(await call(caller, "plugin_call", writeCall, false, key)).toEqual(first);
    expect(effects).toBe(before + 1);
  } finally {
    wired.effectObserved = undefined;
    events.off("restarting", restarting);
    await observed;
  }
});
test("a detached workflow keeps Mac Stop unconfirmed until its running step ends", async () => {
  const files = pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts"
      ? {
          ...file,
          content: `
import { defineApp, object, workflow } from "apps";
export default defineApp({}, {
  workflows: {
    hold: workflow({ input: object({}) }, async (ctx) => {
      await ctx.step.do("held", async (step) => {
        await (await step.fetch("https://api.fixture.invalid/workflow-stop-hold")).text();
        return (await step.fetch("https://api.fixture.invalid/workflow-stop-same-step")).text();
      });
      return ctx.step.do("next", async (step) =>
        (await step.fetch("https://api.fixture.invalid/workflow-stop-next-step")).text());
    }),
  },
});
`,
        }
      : file,
  );
  const installed = await wired.service.install(
    {
      kind: "files",
      name: "Detached workflow Stop fixture",
      files,
      publication: await home.publication("Detached workflow Stop fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workflow Stop fixture did not install");
  const { id } = installed.plugin;
  const entered = Promise.withResolvers<void>();
  let release: (() => void) | undefined;
  let workflowId: string | undefined;
  wired.holdWorkflowStep = (respond) => {
    release = respond;
    entered.resolve();
  };
  const workflowStatus = (run: string) =>
    wired.service.manage({ operation: "workflowRuns.get", input: { app: id, run } }, ownerContext);
  try {
    const caller = await run("full-access");
    const started = doorWorkflowRun.parse(
      await call(caller, "opensteer_plugin_resource_update", {
        pluginId: id,
        change: { action: "workflow.start", workflow: "hold", input: {}, key: randomUUID() },
      }),
    );
    workflowId = started.id;
    await deadline(entered.promise, "Detached workflow never entered its step");
    wired.hostingMacStopped = true;
    expect(await wired.service.agentWork({ stopped: true }, ownerContext)).toBe(true);
    expect(await wired.executions.stopAgentWork()).toBe(true);
    expect(await hasUnfinishedPluginWorkflows(database)).toBe(true);

    release?.();
    release = undefined;
    // Whoever stops asks again until nothing is open, as the Home does for its own computer.
    const ended = { status: "terminated" };
    await vi.waitFor(
      async () => {
        expect(await wired.service.agentWork({ stopped: true }, ownerContext)).toBe(true);
        expect(await workflowStatus(started.id)).toMatchObject(ended);
      },
      { timeout: 10_000, interval: 250 },
    );
    expect(registry.requests.some((request) => request.endsWith("/workflow-stop-same-step"))).toBe(
      true,
    );
    expect(registry.requests.some((request) => request.endsWith("/workflow-stop-next-step"))).toBe(
      false,
    );
    expect(await hasUnfinishedPluginWorkflows(database)).toBe(false);

    wired.hostingMacStopped = false;
    expect(await wired.service.agentWork({ stopped: false }, ownerContext)).toBe(true);
    expect(await workflowStatus(started.id)).toMatchObject(ended);
  } finally {
    release?.();
    wired.holdWorkflowStep = undefined;
    if (wired.hostingMacStopped) {
      wired.hostingMacStopped = false;
      await wired.service.agentWork({ stopped: false }, ownerContext);
    }
    if (workflowId)
      await wired.service.manage(
        { operation: "workflowRuns.stop", input: { app: id, run: workflowId } },
        ownerContext,
      );
    await wired.service.remove({ plugin: id }, ownerContext);
  }
});
test("a step whose go-ahead is still on its way never works after a confirmed Stop", async () => {
  const path = "/workflow-stop-late";
  const installed = await wired.service.install(
    {
      kind: "files",
      name: "Late go-ahead fixture",
      files: pluginFixtureFiles(1).map((file) =>
        file.path === "index.ts"
          ? {
              ...file,
              content: `
import { defineApp, object, workflow } from "apps";
export default defineApp({}, {
  workflows: {
    late: workflow({ input: object({}) }, (ctx) => ctx.step.do("work", async (step) =>
      (await step.fetch("https://api.fixture.invalid${path}")).text())),
  },
});
`,
            }
          : file,
      ),
      publication: await home.publication("Late go-ahead fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Late go-ahead fixture did not install");
  const { id } = installed.plugin;
  const worked = () => registry.requests.filter((request) => request.endsWith(path)).length;
  const authorize = wired.authority.authorize.bind(wired.authority);
  // The run asks several times before and in its step. Whichever answer is on its way when the Stop
  // comes, a confirmed Stop must mean that nothing works any more.
  let turn = 0;
  let seen = 0;
  let reached = Promise.withResolvers<void>();
  let arrive = Promise.withResolvers<void>();
  const asked = vi.spyOn(wired.authority, "authorize").mockImplementation(async (input, signal) => {
    const answer = await authorize(input, signal);
    if (
      input.workflowRun &&
      input.operation === "background" &&
      answer.allowed &&
      ++seen === turn
    ) {
      reached.resolve();
      await arrive.promise;
    }
    return answer;
  });
  const confirmedAt: boolean[] = [];
  try {
    const caller = await run("full-access");
    for (turn = 1; turn <= 4; turn += 1) {
      seen = 0;
      reached = Promise.withResolvers<void>();
      arrive = Promise.withResolvers<void>();
      // The first answer lets the run start, so whoever starts it waits for that one, too.
      const starting = call(caller, "opensteer_plugin_resource_update", {
        pluginId: id,
        change: { action: "workflow.start", workflow: "late", input: {}, key: randomUUID() },
      }).catch(() => undefined);
      await deadline(reached.promise, `The run never asked ${turn} times`);
      wired.hostingMacStopped = true;
      const stopping = wired.service.agentWork({ stopped: true }, ownerContext);
      // A pending Stop is unconfirmed. Await the original below so any failure still fails the test.
      const done = await deadline(stopping, "Stop still pending", 3_000).catch(() => false);
      const confirmed = done && !(await hasUnfinishedPluginWorkflows(database));
      const before = worked();
      confirmedAt.push(confirmed);
      arrive.resolve();
      await Promise.all([starting, stopping]);
      if (confirmed) {
        await expect(
          vi.waitUntil(() => worked() !== before, 2_000),
          `after answer ${turn}`,
        ).rejects.toThrow();
        expect(worked(), `after answer ${turn}`).toBe(before);
      }
      await vi.waitFor(
        async () => {
          expect(await wired.service.agentWork({ stopped: true }, ownerContext)).toBe(true);
          expect(await hasUnfinishedPluginWorkflows(database)).toBe(false);
        },
        { timeout: 10_000, interval: 250 },
      );
      wired.hostingMacStopped = false;
      expect(await wired.service.agentWork({ stopped: false }, ownerContext)).toBe(true);
    }
    // At least one of these answers was a step's, and it kept the Stop unconfirmed.
    expect(confirmedAt).toContain(false);
  } finally {
    arrive.resolve();
    asked.mockRestore();
    if (wired.hostingMacStopped) {
      wired.hostingMacStopped = false;
      await wired.service.agentWork({ stopped: false }, ownerContext);
    }
    await wired.service.remove({ plugin: id }, ownerContext);
  }
}, 120_000);
test("the hosting Mac stops a plugin call in flight and refuses new agent work", async () => {
  const caller = await connect("full-access", "read");
  const entered = Promise.withResolvers<void>();
  wired.waitingForPlugin = entered.resolve;
  const callInFlight = call(caller, "plugin_call", {
    calls: { path: "tools.fixture.wait", input: {} },
  });
  const observed = callInFlight.catch((error: unknown) => error);
  try {
    await deadline(entered.promise, "Plugin call did not reach its provider");
    wired.hostingMacStopped = true;
    const [background, executionsStopped] = await Promise.all([
      wired.service.agentWork({ stopped: true }, ownerContext),
      wired.executions.stopAgentWork(),
    ]);
    expect(background).toBe(true);
    expect(executionsStopped).toBe(true);
    const outcome = await deadline(observed, "Plugin call did not stop");
    expect(outcome).toMatchObject({
      status: "unknown",
      operationId: expect.any(String),
    });
    const settled = await database
      .selectFrom("agentOperations")
      .select(["state", "resultSummary"])
      .where("id", "=", AgentOperationIdSchema.parse(record.parse(outcome).operationId))
      .executeTakeFirstOrThrow();
    expect(settled).toEqual({ state: "unknown", resultSummary: null });
    await agentWork.drain();
    const execution = await database
      .selectFrom("pluginExecutions")
      .select(["state", "terminalEvidenceAt"])
      .where("connectionId", "=", caller.connectionId)
      .executeTakeFirstOrThrow();
    expect(execution).toMatchObject({
      state: expect.stringMatching(/^(cancelled|interrupted)$/u),
      terminalEvidenceAt: expect.any(Date),
    });
    expect(await call(caller, "plugin_call", readCall, true)).toMatchObject({
      error: { code: "computer_stopped" },
    });
    await expect(wired.service.call(readCall, ownerContext)).resolves.toMatchObject({
      state: "completed",
      result: expect.objectContaining({ status: "completed" }),
    });
    await expect(
      wired.service.webhook(
        {
          plugin,
          subscription: "whk_stopped_fixture",
          request: { url: "https://example.com/", method: "GET", headers: {}, body: "" },
        },
        ownerContext,
      ),
    ).rejects.toMatchObject({ tag: "computer_stopped" });
  } finally {
    wired.waitingForPlugin = undefined;
    wired.hostingMacStopped = false;
    await wired.service.agentWork({ stopped: false }, ownerContext);
  }
});
test.each([
  { error: new OperationOutcomeUnknown(), status: "unknown" },
  { error: new Error("Plugin read failed before dispatch"), status: "failed" },
])("a connected plugin read keeps its $status receipt on retry", async ({ error, status }) => {
  const caller = await connect("full-access", "read");
  const key = randomUUID();
  const invoke = () => call(caller, "plugin_call", readCall, true, key);
  const execute = vi.spyOn(wired.executions, "execute").mockRejectedValueOnce(error);
  try {
    const first = await invoke();
    expect(first).toMatchObject({ status, operationId: expect.any(String) });
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["effect", "state", "outcome", "resultSummary"])
        .where("id", "=", AgentOperationIdSchema.parse(first.operationId))
        .executeTakeFirstOrThrow(),
    ).toEqual({ effect: "read", state: status, outcome: status, resultSummary: null });
    expect(await invoke()).toMatchObject({ status, operationId: first.operationId });
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    execute.mockRestore();
  }
});
