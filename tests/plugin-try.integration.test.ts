import { cp, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { PluginHostProcess } from "../apps/host/src/plugins/host/host-process.js";
import { hostFixture } from "./plugin-host.test-support.js";

let f: Awaited<ReturnType<typeof hostFixture>>;
let notes: string;
beforeAll(async () => {
  f = await hostFixture();
  notes = await f.publish("notes");
  const plugin = await f.install("Linked", ["api.crm.example"]);
  const owner = { caller: "personal", mode: "automatic" as const };
  const target = { plugin: plugin.id, requirement: "service", scope: "user" as const };
  const account = await f.home.service.createApiKeyAccount(
    {
      provider: plugin.requirements.accounts.service!.provider,
      method: "key",
      fields: { token: "installed-key" },
    },
    owner,
  );
  const consent = await f.home.service.reviewAccountLink(target, owner);
  await f.home.service.linkAccount({ ...target, account: account.id, consent }, owner);
  // An installed engine plugin has no source repository until the engine attaches one in the
  // background. An engine attaches every missing one before it reports ready, so once a restarted
  // Home's engine answers, no try sees that record change.
  await f.restart();
  const [linked] = await f.home.service.installed({ plugins: [plugin.id] }, owner);
  expect(linked?.links).toMatchObject([{ account: account.id, current: true }]);
  await mkdir(join(f.directory, "draft/migrations"), { recursive: true });
  await writeFile(
    join(f.directory, "draft/package.json"),
    JSON.stringify({
      name: "notes",
      type: "module",
      dependencies: { apps: "2.0.0-next.4", effect: "4.1.6" },
    }),
  );
  await writeFile(
    join(f.directory, "draft/migrations/0001_notes.sql"),
    "CREATE TABLE notes (text TEXT);",
  );
}, 120_000);
afterAll(async () => {
  await f?.close();
});
const source = `
import { Accounts, McpServer, Provider } from "apps";
import { Cron, Effect, Layer, Redacted, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { ClusterCron } from "effect/cluster";
import { HttpClient } from "effect/http";
import { SqlClient } from "effect/sql";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";
const queued=Workflow.make("Queued",{payload:{},idempotencyKey:()=>"first"});
const work=queued.toLayer(()=>Activity.make({name:"unexpected",execute:Effect.gen(function*(){
 const sql=yield* SqlClient.SqlClient;
 yield* sql.unsafe("INSERT INTO notes VALUES ('from workflow')");
}).pipe(Effect.orDie)}));
const accounts=Accounts.declare({user:{crm:Provider.apiKey({name:"CRM",label:"Key",hosts:["api.crm.example"]})}});
const save=Tool.make("save",{success:Schema.String,dependencies:[HttpClient.HttpClient,WorkflowEngine.WorkflowEngine]});
const read=Tool.make("read",{success:Schema.Array(Schema.String)}).annotate(Tool.Readonly,true);
const tools=Toolkit.make(save,read);
const live=tools.toLayer(Effect.gen(function*(){
  const sql=yield* SqlClient.SqlClient;
  return {
    save:()=>Effect.gen(function*(){
      yield* queued.execute({},{discard:true});
      const crm=yield* accounts.user.crm.mine;
      const key=Redacted.value(yield* crm.accessToken);
      const response=yield* crm.http.get("https://api.crm.example/contacts");
      yield* sql.unsafe("INSERT INTO notes VALUES ('from tool')");
      return [key==="fake-key"?"raw":"sealed",response.status,yield* response.text].join(" ");
    }).pipe(Effect.orDie),
    read:()=>sql.unsafe("SELECT text FROM notes ORDER BY rowid").pipe(Effect.map(rows=>rows.map(r=>r.text)),Effect.orDie)
  };
}));
const job=(name)=>ClusterCron.make({name,cron:Cron.parseUnsafe("0 0 0 * * *","UTC"),execute:Effect.gen(function*(){
 const sql=yield* SqlClient.SqlClient;
 yield* sql.unsafe("INSERT INTO notes VALUES (?)",[name]);
 yield* Effect.log(name);
}).pipe(Effect.orDie)});
export const app=Layer.mergeAll(work,job("daily"),job("other"),McpServer.toolkit(tools).pipe(Layer.provide(live),
  Layer.provide(McpServer.layerHttpRequestScoped({name:"notes",version:"1",path:"/mcp",protocols:[McpProtocol.v2026_07_28]}))));
`;

async function snapshot() {
  const db = f.database;
  return {
    plugins: await db.selectFrom("plugins").selectAll().orderBy("id").execute(),
    versions: await db.selectFrom("pluginVersions").selectAll().execute(),
    builds: await db.selectFrom("pluginHostBuilds").selectAll().execute(),
    executions: await db.selectFrom("pluginExecutions").selectAll().execute(),
    requests: await db.selectFrom("requests").selectAll().execute(),
    installed: await f.home.service.installed({}, { caller: "personal", mode: "automatic" }),
    data: await f.home.client.query(notes, {
      sql: "SELECT * FROM notes",
      maxRows: 100,
      maxBytes: 10000,
      maxCellChars: 100,
    }),
    files: (await readdir(f.home.process.directory, { recursive: true })).sort(),
  };
}
function cleanupCheck() {
  const close = vi.spyOn(PluginHostProcess.prototype, "close");
  return async () => {
    expect(close).toHaveBeenCalledTimes(1);
    const process = close.mock.contexts[0];
    if (!(process instanceof PluginHostProcess)) throw new Error("Missing draft host");
    expect(process.state()).not.toHaveProperty("pid");
    expect(process.directory).not.toBe(f.home.process.directory);
    await expect(stat(dirname(dirname(process.directory)))).rejects.toMatchObject({
      code: "ENOENT",
    });
  };
}
test("a draft uses only its fake links, database and one job, with no real network or durable record", async () => {
  const caller = await f.run();
  await writeFile(join(f.directory, "draft/index.ts"), source);
  const before = await snapshot();
  const credential = vi.spyOn(f.home.service, "accountCredential");
  const cleaned = cleanupCheck();
  const result = await f.call(caller, "opensteer_plugin_try", {
    path: "draft",
    accounts: { "crm:ann": "fake-key" },
    calls: [
      { tool: "save", input: {}, as: "ann" },
      { job: "daily" },
      { job: "daily" },
      { tool: "read", input: {} },
    ],
  });
  await cleaned();
  expect(credential).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
  expect(result).toMatchObject({
    build: { ok: true, errors: [] },
    description: {
      accounts: [{ name: "crm", owner: "user", provider: { hosts: ["api.crm.example"] } }],
    },
    tools: expect.arrayContaining([
      expect.objectContaining({ name: "read" }),
      expect.objectContaining({ name: "save" }),
    ]),
    results: [
      {
        tool: "save",
        wouldWaitForApproval: true,
        result: { structuredContent: "sealed 403 Network disabled for this plugin try." },
      },
      {
        job: "daily",
        result: { ok: true },
        runs: expect.arrayContaining([expect.objectContaining({ status: "completed" })]),
      },
      {
        job: "daily",
        result: { ok: true },
        runs: expect.arrayContaining([expect.objectContaining({ status: "completed" })]),
      },
      {
        tool: "read",
        wouldWaitForApproval: false,
        result: { structuredContent: ["from tool", "daily", "daily"] },
      },
    ],
    logs: expect.arrayContaining([expect.objectContaining({ message: ["daily"] })]),
  });
  expect(JSON.stringify(result)).not.toMatch(/fake-key|installed-key/u);
}, 90_000);
test("the bundled mail sample lists only the fake links of each caller", async () => {
  await cp(
    new URL("../apps/runner/agent-skills/skills/plugins/samples/accounts/", import.meta.url),
    join(f.directory, "mail"),
    { recursive: true },
  );
  const caller = await f.run("auto");
  const before = await snapshot();
  const cleaned = cleanupCheck();
  const result = await f.call(caller, "opensteer_plugin_try", {
    path: "mail",
    accounts: { "mail:ann#work": "fake-work", "mail:bob#home": { access_token: "fake-home" } },
    calls: [
      { tool: "mailboxes", input: {}, as: "ann" },
      { tool: "mailboxes", input: {}, as: "bob" },
      { tool: "inbox", input: { id: "acc_work" }, as: "bob" },
    ],
  });
  await cleaned();
  expect(await snapshot()).toEqual(before);
  expect(result).toMatchObject({
    build: { ok: true },
    results: [
      { result: { structuredContent: [{ id: "acc_work", label: "work" }] } },
      { result: { structuredContent: [{ id: "acc_home", label: "home" }] } },
      { result: { isError: true } },
    ],
  });
}, 90_000);

test("a compile error points at the source and discards the draft", async () => {
  const caller = await f.run("auto");
  await writeFile(join(f.directory, "draft/index.ts"), "export const app = ;");
  const before = await snapshot();
  const cleaned = cleanupCheck();
  expect(await f.call(caller, "opensteer_plugin_try", { path: "draft" })).toMatchObject({
    build: { ok: false, errors: [expect.stringMatching(/index\.ts/u)] },
  });
  await cleaned();
  expect(await snapshot()).toEqual(before);
}, 90_000);
test("refuses a network allowance under ask mode and readmits a narrowed Run before building", async () => {
  const input = { path: "missing", allowNetwork: true };
  await expect(f.call(await f.run(), "opensteer_plugin_try", input)).rejects.toThrow(
    /Auto or Full/u,
  );
  const caller = await f.run("auto");
  await f.database
    .updateTable("threads")
    .set({ accessMode: "approval-required" })
    .where("id", "=", caller.thread.id)
    .execute();
  await expect(f.call(caller, "opensteer_plugin_try", input)).rejects.toThrow(/no longer/u);
});
