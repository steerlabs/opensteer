import { once } from "node:events";
import { PluginHostError } from "../apps/host/src/plugins/host/host-error.js";
import { PluginAccounts } from "../apps/host/src/plugins/host/host-accounts.js";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { z } from "zod";
import { RequestIdSchema, ThreadAccessModeSchema } from "../packages/core/src/index.js";
import { hostFixture } from "./plugin-host.test-support.js";

let f: Awaited<ReturnType<typeof hostFixture>>;
let notes: string;
const pending = z.object({
  status: z.literal("pending"),
  executionId: z.string(),
  requestId: RequestIdSchema,
});
const receipt = z.object({ status: z.string(), executionId: z.string() });
const count = { path: "tools.notes.count", input: {} };
const add = { path: "tools.notes.add_note", input: { text: "a note" } };
const slow = { path: "tools.notes.slow", input: {} };
const value = (value: unknown) => ({
  status: "completed",
  result: { execution: { ok: true, value: { ok: true, value } } },
});
const query = async (sql: string) => {
  const answer = await f.home.client.query(notes, {
    sql,
    maxRows: 100,
    maxBytes: 10000,
    maxCellChars: 100,
  });
  if (!answer.ok) throw new Error(answer.error.message);
  return answer.value.rows;
};
const saved = async () => Number((await query("SELECT count(*) FROM notes"))[0]![0]);
beforeAll(async () => {
  f = await hostFixture();
  notes = await f.publish("notes");
  await f.publish("other");
  await f.install("Fixture");
}, 120000);
afterEach(() => expect(f.errors.splice(0)).toEqual([]));
afterAll(async () => {
  await f?.close();
});

test("internal listings are anonymous, release their invocation and search and describe beside the engine", async () => {
  const issue = vi.spyOn(f.home.grants, "issue");
  try {
    await f.home.tools.refresh(f.owner, notes);
    const listing = issue.mock.results.at(-1)?.value;
    expect(listing?.invocation).toMatchObject({ plugin: notes, caller: null });
    expect(
      f.home.invocations.resolve({
        plugin: notes,
        invocation: listing!.invocation.id,
        build: listing!.invocation.build,
      }),
    ).toBeUndefined();
  } finally {
    issue.mockRestore();
  }
  expect(await f.storage.tools(f.owner, [notes])).toHaveLength(4);
  const caller = await f.run();
  const found = await f.call(caller, "plugin_search", { limit: 50 });
  expect(found).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ path: count.path }),
      expect.objectContaining({ path: "tools.fixture.read" }),
    ]),
  });
  const detail = await f.call(caller, "plugin_describe", {
    paths: [add.path, "tools.fixture.read", "tools.notes.coun"],
  });
  expect(detail).toMatchObject({
    items: [
      { path: add.path, signature: expect.stringContaining("text") },
      { path: "tools.fixture.read", signature: expect.stringContaining("amount") },
    ],
    missing: [{ path: "tools.notes.coun", matches: expect.arrayContaining([count.path]) }],
  });
  expect(
    await f.call(caller, "plugin_call", {
      calls: { path: "tools.fixture.read", input: { amount: 3 } },
    }),
  ).toMatchObject(value(4));
});

test("a connected reader sees and runs only the granted installation's reads", async () => {
  const reader = await f.connect(notes);
  await expect(
    f.call(reader, "opensteer_plugin_export", { pluginId: notes, directory: "copy" }),
  ).rejects.toMatchObject({ code: "forbidden" });
  const page = await f.call(reader, "plugin_search", { limit: 1 });
  expect(page).toMatchObject({ items: [{ path: count.path }], remaining: 0, next: null });
  const detail = await f.call(reader, "plugin_describe", {
    paths: [add.path, "tools.other.count"],
  });
  expect(detail).toMatchObject({
    items: [],
    missing: [{ path: add.path }, { path: "tools.other.count", matches: [] }],
  });
  await expect(f.call(reader, "plugin_call", { calls: add })).rejects.toThrow(/unavailable/iu);
  expect(await f.call(reader, "plugin_call", { calls: count })).toMatchObject({
    ...value({ notes: await saved() }),
    operationId: expect.any(String),
  });
});

test("turning a plugin off blocks discovery and calls while preserving the owner's own reads", async () => {
  const caller = await f.run();
  await f.home.records.setAccess(f.owner, notes, "off");
  try {
    expect(await f.call(caller, "plugin_search", { namespace: "tools.notes" })).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          path: count.path,
          blocked: expect.objectContaining({ code: "access_denied" }),
        }),
      ]),
    });
    expect(await f.call(caller, "plugin_call", { calls: add })).toMatchObject({
      result: { execution: { value: { ok: false, error: { code: "access_denied" } } } },
    });
    expect(
      await f.executions.callOwner(f.owner, {
        pluginId: notes,
        tool: "count",
        input: {},
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ result: { status: "completed" } });
  } finally {
    await f.home.records.setAccess(f.owner, notes, "all");
  }
});

test.each(ThreadAccessModeSchema.options)(
  "a read completes without a Request in %s",
  async (mode) => {
    const caller = await f.run(mode);
    const result = await f.call(caller, "plugin_call", { calls: count });
    expect(result).toMatchObject(value({ notes: await saved() }));
    expect(await f.home.records.execution(receipt.parse(result).executionId)).toMatchObject({
      runner: "host",
      requestId: null,
    });
  },
);

test("an approval and its exact argument survive restart, dispatch once and replay the receipt", async () => {
  const caller = await f.run();
  const before = await saved();
  const { executionId, requestId } = pending.parse(
    await f.call(caller, "plugin_call", { calls: add }),
  );
  expect(await f.home.store.requests.get(requestId)).toMatchObject({
    kind: "plugin.approval",
    presentation: { plugin: { decision: { arguments: add.input } } },
  });
  expect(await saved()).toBe(before);
  await f.answer(requestId);
  await f.restart();
  for (let i = 0; i < 2; i++)
    expect(await f.call(caller, "plugin_resume", { executionId })).toMatchObject(
      value({ notes: before + 1 }),
    );
  expect(await saved()).toBe(before + 1);
  const row = await f.home.records.execution(executionId);
  expect(row?.hostCall).not.toHaveProperty("sealed");
});

test("an autonomous write and mixed outcomes in a batch keep their original indexes", async () => {
  const caller = await f.run("auto");
  const before = await saved();
  expect(await f.call(caller, "plugin_call", { calls: add })).toMatchObject(
    value({ notes: before + 1 }),
  );
  expect(
    await f.call(caller, "plugin_call", {
      calls: [count, { path: "tools.other.missing", input: {} }, add],
    }),
  ).toMatchObject({
    status: "completed",
    result: {
      execution: {
        value: [
          { path: count.path, ok: true },
          { path: "tools.other.missing", ok: false },
          { path: add.path, ok: true },
        ],
      },
    },
  });
  expect(await saved()).toBe(before + 2);
});

test("each write in a batch needs its own decision and a decline stays at its index", async () => {
  const caller = await f.run();
  const before = await saved();
  const first = pending.parse(
    await f.call(caller, "plugin_call", {
      calls: [add, { ...add, input: { text: "second" } }],
    }),
  );
  await f.answer(first.requestId, false);
  const resume = () => f.call(caller, "plugin_resume", { executionId: first.executionId });
  const second = pending.parse(await resume());
  expect(second.executionId).toBe(first.executionId);
  expect(second.requestId).not.toBe(first.requestId);
  expect(await f.home.store.requests.get(second.requestId)).toMatchObject({
    presentation: { plugin: { decision: { arguments: { text: "second" } } } },
  });
  expect(await saved()).toBe(before);
  await f.answer(second.requestId);
  expect(await resume()).toMatchObject({
    status: "completed",
    result: {
      execution: {
        value: [
          { ok: false, error: { code: "declined_by_person" } },
          { ok: true, value: { notes: before + 1 } },
        ],
      },
    },
  });
  expect(await saved()).toBe(before + 1);
});

test("a settings change refreshes the listing and invalidates an earlier approval", async () => {
  const caller = await f.run();
  const before = await saved();
  const { executionId, requestId } = pending.parse(
    await f.call(caller, "plugin_call", { calls: add }),
  );
  await f.answer(requestId);
  const listed = (await f.storage.tool(f.owner, notes, "count"))!.listedAt;
  await f.home.settings.generate(notes, {
    settings: [
      {
        name: "KEY",
        kind: "generated",
        label: null,
        description: null,
        default: null,
        checked: false,
      },
    ],
  });
  await f.call(caller, "plugin_search", { namespace: "tools.notes" });
  const refreshed = (await f.storage.tool(f.owner, notes, "count"))!.listedAt;
  expect(refreshed.getTime()).toBeGreaterThan(listed.getTime());
  expect(await f.call(caller, "plugin_resume", { executionId })).toMatchObject({
    status: "failed",
    reason: expect.stringContaining("context-changed"),
  });
  expect(await saved()).toBe(before);
});

test("startup marks a claimed write without a receipt unknown and never sends it again", async () => {
  const caller = await f.run("auto");
  const before = await saved();
  const { executionId } = receipt.parse(await f.call(caller, "plugin_call", { calls: add }));
  const sent = (await f.home.records.execution(executionId))!.hostCall!;
  expect(sent.sentAt).toBeTruthy();
  expect(await f.home.records.claimHostSend(executionId, sent.round)).toBeUndefined();
  // Reconstruct the durable state just before the reply transaction committed.
  await f.database
    .updateTable("pluginExecutions")
    .set({
      state: "running",
      terminalEvidenceAt: null,
      result: null,
    })
    .where("id", "=", executionId)
    .execute();
  expect(await f.home.records.claimHostSend(executionId, sent.round)).toBeUndefined();
  await f.restart();
  const resume = () => f.call(caller, "plugin_resume", { executionId });
  for (let i = 0; i < 2; i++)
    expect(await resume()).toMatchObject({
      status: "interrupted",
      reason: expect.stringContaining("outcome-unknown"),
    });
  expect(await saved()).toBe(before + 1);
});

test("a different argument digest cannot inherit an approval", async () => {
  const caller = await f.run();
  const before = await saved();
  const { executionId, requestId } = pending.parse(
    await f.call(caller, "plugin_call", { calls: add }),
  );
  await f.answer(requestId);
  const call = (await f.home.records.execution(executionId))!.hostCall!;
  await f.home.records.update(executionId, {
    hostCall: {
      ...call,
      calls: call.calls.map((item) => ({ ...item, inputDigest: "a".repeat(64) })),
    },
  });
  expect(await f.call(caller, "plugin_resume", { executionId })).toMatchObject({
    status: "failed",
    reason: expect.stringMatching(/changed/i),
  });
  expect(await saved()).toBe(before);
});

test("a different version of the same build cannot inherit an approval", async () => {
  const caller = await f.run();
  const before = await saved();
  const { executionId, requestId } = pending.parse(
    await f.call(caller, "plugin_call", { calls: add }),
  );
  await f.answer(requestId);
  await f.publish("notes", notes);
  expect(await f.call(caller, "plugin_resume", { executionId })).toMatchObject({
    status: "failed",
    reason: expect.stringContaining("context-changed"),
  });
  expect(await saved()).toBe(before);
});

test("a plugin question can be answered after Home and workerd restart", async () => {
  const caller = await f.run("full-access");
  const result = await f.call(caller, "plugin_call", {
    calls: { path: "tools.notes.clear_notes", input: {} },
  });
  expect(result).toMatchObject({ status: "pending" });
  const { executionId, requestId } = pending.parse(result);
  expect(await f.home.store.requests.get(requestId)).toMatchObject({
    kind: "plugin.input",
    presentation: { detail: "Delete all notes?" },
  });
  await f.restart();
  await f.answer(requestId);
  expect(await f.call(caller, "plugin_resume", { executionId })).toMatchObject(
    value({ outcome: expect.stringMatching(/^deleted /), handlerRuns: 2 }),
  );
  expect(await saved()).toBe(0);
});

test("one confined program calls two host plugins with approval inside the program", async () => {
  const caller = await f.run();
  const result = await f.call(caller, "plugin_execute", {
    code: "const a=await tools.other.count({}); return await tools.notes.add_note({text:String(a.notes)})",
  });
  expect(result).toMatchObject({ status: "pending" });
  const { executionId, requestId } = pending.parse(result);
  await f.answer(requestId);
  expect(await f.call(caller, "plugin_resume", { executionId })).toMatchObject({
    status: "completed",
    result: { execution: { ok: true, value: { notes: expect.any(Number) } } },
  });
});

test("a mixed batch or program is rejected before the first write", async () => {
  const caller = await f.run("auto");
  const before = await saved();
  await expect(
    f.call(caller, "plugin_call", {
      calls: [add, { path: "tools.fixture.read", input: { amount: 1 } }],
    }),
  ).rejects.toThrow(/split/i);
  await expect(
    f.call(caller, "plugin_execute", {
      code: 'await tools.notes.add_note({text:"no"});return tools.fixture.read({amount:1})',
    }),
  ).rejects.toThrow(/split/i);
  expect(await saved()).toBe(before);
});

test("the owner's call uses the same host and one receipt per write key", async () => {
  const before = await saved();
  const input = {
    pluginId: notes,
    tool: "add_note",
    input: add.input,
    idempotencyKey: randomUUID(),
  };
  for (let i = 0; i < 2; i++)
    expect(await f.executions.callOwner(f.owner, input)).toMatchObject({
      result: { status: "completed", value: { notes: before + 1 } },
    });
  expect(
    await f.executions.callOwner(f.owner, {
      ...input,
      idempotencyKey: randomUUID(),
      tool: "count",
      input: {},
      readOnly: true,
    }),
  ).toMatchObject({ result: { status: "completed", value: { notes: before + 1 } } });
});

test("an owner's write with no usable reply stays interrupted across a retry", async () => {
  const input = {
    pluginId: notes,
    tool: "add_note",
    input: add.input,
    idempotencyKey: randomUUID(),
  };
  const client = f.home.client;
  const original = client.mcp.bind(client);
  const before = await saved();
  const call = vi.spyOn(client, "mcp").mockImplementation(async (...args) => {
    const answer = await original(...args);
    if (args[2].method === "tools/call") throw new PluginHostError("plugin", "Missing report");
    return answer;
  });
  try {
    for (let i = 0; i < 2; i++)
      expect(await f.executions.callOwner(f.owner, input)).toMatchObject({
        result: { status: "unknown" },
      });
    expect(await saved()).toBe(before + 1);
  } finally {
    call.mockRestore();
  }
});

test("skills are listed and read from both sources and background resources are empty", async () => {
  const caller = await f.run();
  const list = await f.call(caller, "plugin_skills", { app: "notes" });
  expect(list).toMatchObject({ skills: [{ name: "packaged" }, { name: "served" }] });
  for (const name of ["packaged", "served"])
    expect(await f.call(caller, "plugin_skills", { app: "notes", name })).toMatchObject({
      name,
      content: expect.stringContaining("notes."),
      files: ["SKILL.md"],
    });
  await expect(
    f.call(caller, "plugin_skills", { app: "notes", name: "served", revision: "f".repeat(64) }),
  ).rejects.toThrow(/changed/iu);
  expect(
    await f.call(caller, "plugin_resources", { pluginId: notes, resource: "schedules" }),
  ).toEqual({ definitions: [], schedules: [], runs: [] });
  expect(
    await f.call(caller, "opensteer_plugin_resource_update", {
      pluginId: notes,
      change: { action: "workflow.stop", runId: "missing" },
    }),
  ).toEqual({ items: [], changed: false });
});

test("a plugin cannot request a different owner's account through the live capability server", async () => {
  const list = vi.spyOn(PluginAccounts.prototype, "list");
  const credential = vi.spyOn(f.home.service, "accountCredential");
  try {
    expect(await f.foreignAccount()).toMatchObject({
      structuredContent: [{ id: "denied", label: "denied" }],
    });
    const index = list.mock.calls.findIndex(
      ([request]) => request.owner.kind === "user" && request.owner.userId === "another-owner",
    );
    expect(index).toBeGreaterThanOrEqual(0);
    expect(await list.mock.results[index]!.value).toMatchObject({
      ok: false,
      error: { reason: "NotLinked" },
    });
    expect(credential).not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
    credential.mockRestore();
  }
});

test("the registry and engine cannot take each other's namespace", async () => {
  const duplicate = await f.install("Notes");
  expect(duplicate.slug).toBe("notes-2");
  await expect(f.publish("fixture")).rejects.toThrow(/namespace|unique/i);
});

test("activating another build during a write records an unknown outcome", async () => {
  const caller = await f.run("auto");
  const before = await saved();
  const {
    host: { build },
  } = (await f.home.tools.plugins(f.owner)).find((app) => app.id === notes)!;
  const bundle = (await f.home.builds.readBuild(build))! + " ";
  const next = createHash("sha256").update(bundle).digest("hex");
  await f.home.builds.putBuild(next, bundle);
  const started = once(f.events, "changed");
  const answer = f.call(caller, "plugin_call", { calls: slow });
  await started;
  try {
    await f.home.client.activate(notes, next, randomUUID());
    expect(await answer).toMatchObject({
      status: "interrupted",
      reason: expect.stringContaining("outcome-unknown"),
    });
    expect((await query("SELECT text FROM notes WHERE text='running'")).length).toBe(1);
    expect(await saved()).toBeGreaterThan(before);
  } finally {
    await f.home.client.activate(notes, build, randomUUID());
  }
});

test("cancelling the task interrupts workerd's live tool", async () => {
  const caller = await f.run("auto");
  const before = await saved();
  const started = once(f.events, "changed");
  const answer = f.call(caller, "plugin_call", { calls: slow });
  await started;
  expect(await saved()).toBe(before + 1);
  const cancelled = () => query("SELECT text FROM notes WHERE text='cancelled'");
  const prior = await cancelled();
  await f.executions.stopRun(caller.claims.runId);
  expect(await answer).toMatchObject({
    status: "interrupted",
    reason: expect.stringContaining("outcome-unknown"),
  });
  // A cancelled task has already released its grant, so the Home receives no report.
  await vi.waitFor(async () => expect(await cancelled()).toEqual([...prior, ["cancelled"]]), {
    timeout: 8000,
  });
});

test("a lost write stays unknown without retry and a host failure stays scoped", async () => {
  const caller = await f.run("auto");
  const before = await saved();
  const started = once(f.events, "changed");
  const answer = f.call(caller, "plugin_call", { calls: slow });
  await started;
  expect(await saved()).toBe(before + 1);
  process.kill(f.home.process.currentProcess()!.pid, "SIGKILL");
  const result = await answer;
  expect(result).toMatchObject({
    status: "interrupted",
    reason: expect.stringContaining("outcome-unknown"),
  });
  const { executionId } = receipt.parse(result);
  expect(await f.call(caller, "plugin_resume", { executionId })).toMatchObject({
    status: "interrupted",
    reason: expect.stringContaining("Check"),
  });
  expect(await f.call(caller, "plugin_search", { namespace: "tools.notes" })).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({
        path: count.path,
        blocked: expect.objectContaining({ code: "unavailable" }),
      }),
    ]),
  });
  expect(
    await f.call(caller, "plugin_call", {
      calls: { path: "tools.fixture.read", input: { amount: 2 } },
    }),
  ).toMatchObject(value(3));
  await f.restart();
  expect(await saved()).toBe(before + 1);
});
