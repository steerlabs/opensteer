import { companyOf, PluginAgentStore } from "@opensteer/database";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testRpcData } from "../server/test-host-api-request.js";
import { SandboxPart } from "./parts/sandbox-part.js";
import { installOwnMail, personal, startCompanyHome } from "./company-plugins.test-support.js";

it("keeps the person's own plugins from running where only the company's may, and gives them back as they were", async (test) => {
  const home = await startCompanyHome(test);
  const { host, service, give, call, command, done, installed, runs, screen } = home;
  const auth = { headers: host.ownerHeaders };
  const { pluginId } = await installOwnMail(home);
  await done({ type: "plugins.schedule.configure", pluginId, schedule: "hourly", enabled: true });
  const webhook = await vi.waitFor(
    async () => {
      const [hook] = (await screen(pluginId)).webhooks;
      expect(hook?.status).toBe("active");
      return hook!.id;
    },
    { timeout: 60_000 },
  );
  const scheduleOf = async () => (await screen(pluginId)).schedules[0]?.settings;
  const deliver = async () =>
    (
      await fetch(new URL(`/hooks/v1/plugins/${pluginId}/${webhook}`, host.origin), {
        method: "POST",
      })
    ).status;
  const page = () => host.api["plugins.page.view"]({ pluginId, theme: "light" } as never);
  const saved = () => new PluginAgentStore(host.store.database).settings(host.ownerId);
  const before = await saved();
  // It works, and reaches nothing on a private network: that is the company's plugins' alone.
  expect([await call(pluginId, "hello"), await call(pluginId, "peek")]).toEqual([
    "hello",
    expect.not.stringMatching(/^200/u),
  ]);
  expect(await deliver()).toBe(200);
  expect((await page()).ok).toBe(true);
  const schedule = await scheduleOf();
  expect(schedule).toMatchObject({ enabled: true });

  await done({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} });
  await give({
    limits: { companyOnly: ["plugins"] },
    plugins: { tools: { mcp: `${service}/mcp` } },
  });
  const reason = "Not allowed by Acme.";
  // A run under way ends at its next step, and says whose word it was.
  await vi.waitFor(
    async () =>
      expect(await runs(pluginId)).toEqual([["errored", expect.stringContaining(reason)]]),
    { timeout: 30_000 },
  );
  expect(await call(pluginId, "hello")).toEqual({
    status: "refused",
    code: "company_not_allowed",
    reason,
  });
  expect(await deliver()).not.toBe(200);
  const refused = await page();
  expect(refused).toMatchObject({ ok: false, error: { message: reason } });
  expect((await installed())[0]).toMatchObject({
    id: pluginId,
    decision: "refuse",
    refused: reason,
  });
  // Its page still says what it has, without running any of it to find out.
  expect(await screen(pluginId)).toMatchObject({
    backgroundUnavailable: reason,
    page: { unavailable: reason },
    schedules: [],
    workflows: null,
    webhooks: [{ id: webhook }],
  });
  for (const input of [
    { type: "plugins.install", source: { kind: "catalog", catalogId: "calendar" } },
    { type: "plugins.install", source: { kind: "mcp", url: `${service}/mcp`, name: "Own" } },
    { type: "plugins.schedule.configure", pluginId, schedule: "hourly", enabled: true },
    { type: "plugins.workflow.start", pluginId, workflow: "any", input: {} },
    { type: "plugins.update", pluginId },
  ])
    expect(await command(input), input.type).toMatchObject({
      ok: false,
      error: { message: reason },
    });
  // The catalog lists what can be had here, and that is the company's.
  const listed = await testRpcData(host.origin, "plugins.catalog.list", {}, auth);
  expect(listed.items.map(({ id }) => id)).toEqual(["company:tools"]);

  // Nothing of it wakes a resting engine: not its schedule, now due, and not a delivery.
  const engine = host.runtime.plugins;
  const rests = () =>
    vi.waitFor(async () => expect(await engine.stopIfIdle()).toBe(true), { timeout: 30_000 });
  await rests();
  const { generation } = engine.state();
  await sql`update plugin_engine.plugin_engine_schedules
    set next_at = (now() at time zone 'UTC') - interval '1 minute' where app = ${pluginId}`.execute(
    host.store.database,
  );
  await engine.companyChanged();
  expect(await deliver()).toBe(503);
  expect(engine.state()).toMatchObject({ status: "idle", generation });

  // Allowed again, what was due meanwhile starts it, once, and everything is as it was.
  await give({});
  const ran = async () =>
    (
      await sql<{
        status: string;
      }>`select status from plugin_engine.plugin_engine_scheduled_runs
        where app = ${pluginId}`.execute(host.store.database)
    ).rows.map(({ status }) => status);
  await vi.waitFor(async () => expect(await ran()).toEqual(["succeeded"]), { timeout: 60_000 });
  expect(engine.state().generation).toBeGreaterThan(generation);
  expect((await installed())[0]).not.toHaveProperty("refused");
  expect(await saved()).toEqual(before);
  expect(await call(pluginId, "hello")).toBe("hello");
  expect(await deliver()).toBe(200);
  expect((await page()).ok).toBe(true);
  expect(await scheduleOf()).toMatchObject({ enabled: true });
  companyOf(host.store.database).set(null);
}, 240_000);

it("takes over a plugin the person had, with the company's account over theirs, and gives it back", async (test) => {
  const home = await startCompanyHome(test);
  const { service, give, given, states, call, command, installed, accounts } = home;
  const { pluginId, target, consent } = await installOwnMail(home);
  const mail = {
    catalog: "mail",
    required: true,
    accounts: { mail: { token: "mail-key" } },
    privateOrigins: [service],
  };
  await give({ plugins: { mail } }, {}, { "mail-key": "company-secret" });
  expect(states()).toEqual({ mail: "installed" });
  // The same plugin, at the same version, with the company's account in it.
  expect((await given()).get("mail")).toMatchObject({ id: pluginId, activeVersion: 1 });
  expect(await call(pluginId, "whoami")).toBe("200 Bearer company-secret");
  const [own] = await accounts();
  expect(own?.links).toEqual([]);
  // Nobody puts theirs in its place meanwhile.
  expect(
    await command({ type: "plugins.account.link", ...target, accountId: own!.id, consent }),
  ).toMatchObject({ ok: false, error: { message: "Acme provides this account." } });

  // Where only the company's may be, one it gives is one of them.
  const strict = { limits: { companyOnly: ["plugins"] } };
  await give({ plugins: { mail }, ...strict }, {}, { "mail-key": "company-secret" });
  expect(await call(pluginId, "hello")).toBe("hello");
  // Given back under the limit it is the person's, so it waits; without the limit it is as it was.
  await give(strict);
  expect(await call(pluginId, "hello")).toMatchObject({ reason: "Not allowed by Acme." });
  await give({});
  expect(await call(pluginId, "hello")).toBe("hello");
  expect((await installed())[0]).toMatchObject({ id: pluginId, version: 1, update: "current" });
  expect(
    (await accounts()).map(({ id, links }) => [id, links.map((link) => link.pluginId)]),
  ).toEqual([[own!.id, [pluginId]]]);
  // And the company's private network is out of its reach again.
  expect(await call(pluginId, "peek")).not.toBe("200");
}, 240_000);

it("keeps a plugin the company's, without its secrets, once only a later version can read its entry", async (test) => {
  const home = await startCompanyHome(test);
  const { service, give, given, states, call, command, installed, done } = home;
  await done({ type: "plugins.install", source: { kind: "catalog", catalogId: "calendar" } });
  const { id } = (await installed()).find(({ name }) => name === "calendar")!;
  const { pluginId } = await installOwnMail(home);
  const calendar = { catalog: "calendar", required: true };
  const mail = {
    catalog: "mail",
    required: true,
    accounts: { mail: { token: "mail-key" } },
    privateOrigins: [service],
  };
  await give({ plugins: { calendar, mail } }, {}, { "mail-key": "company-secret" });
  expect(await call(pluginId, "whoami")).toBe("200 Bearer company-secret");

  // IT withdraws the key, and both entries say what only a later version can read.
  const later = {
    calendar: { ...calendar, privateOrigins: { zone: "crm" }, network: "crm" },
    mail: { ...mail, accounts: { mail: { from: "workload" } }, required: { for: "sales" }, for: 1 },
  };
  await give({ plugins: later });
  const outdated = ["installed", "opensteer-outdated"];
  expect(states()).toEqual({ calendar: outdated, mail: outdated });
  const rows = await given();
  expect([rows.get("calendar")?.id, rows.get("mail")?.id]).toEqual([id, pluginId]);
  expect((await installed()).map(({ company }) => company)).toEqual([
    { required: true },
    { required: true },
  ]);
  expect(await call(pluginId, "whoami")).not.toContain("company-secret");
  for (const each of [id, pluginId])
    expect(await command({ type: "plugins.remove", pluginId: each })).toMatchObject({
      ok: false,
      error: { message: "Acme requires this plugin, so it can't be removed." },
    });

  // This Opensteer can read them again, and all of it is as it was.
  await give({ plugins: { calendar, mail } }, {}, { "mail-key": "company-secret" });
  expect(states()).toEqual({ calendar: "installed", mail: "installed" });
  expect(await call(pluginId, "whoami")).toBe("200 Bearer company-secret");
}, 240_000);

it("lets nobody else's version of a plugin become active that the rules took over while it was built", async (test) => {
  const home = await startCompanyHome(test);
  const { host, service, give, given, command, call, installed, manifest } = home;
  const { pluginId } = await installOwnMail(home);
  const mail = {
    catalog: "mail",
    required: true,
    accounts: { mail: { token: "mail-key" } },
    privateOrigins: [service],
  };
  // What the agent wrote, as the computer with the folder reads it.
  vi.spyOn(SandboxPart.prototype, "source").mockResolvedValueOnce({
    files: [
      { path: "package.json", content: manifest },
      { path: "index.ts", content: `${personal(`${service}/crm`)} // Changed here.` },
    ],
    page: false,
  });
  const engine = host.runtime.plugins;
  const install = engine.install.bind(engine);
  const built = vi.spyOn(engine, "install").mockImplementationOnce((...asked) => {
    const [input, caller, signal, admit] = asked;
    return install(input, caller, signal, async (...sent) => {
      await admit?.(...sent);
      // The Host let it pass. Before the engine has built it, the plugin is the company's.
      await give({ plugins: { mail } }, {}, { "mail-key": "company-secret" });
      expect((await given()).get("mail")?.id).toBe(pluginId);
    });
  });
  const parts = { sandbox: { path: "mail" } };
  const publish = await command({ type: "plugins.publish", pluginId, name: "mail", parts });
  expect(built).toHaveBeenCalled();
  expect(publish).toMatchObject({
    ok: false,
    error: { message: "Acme manages this plugin, so it can't be changed here." },
  });
  // It is still the catalog's version, now with the company's account.
  expect((await installed())[0]).toMatchObject({ id: pluginId, version: 1, update: "current" });
  expect(await call(pluginId, "whoami")).toBe("200 Bearer company-secret");
}, 240_000);

it("keeps a plugin the company gives again while its removal waited for the engine", async (test) => {
  const home = await startCompanyHome(test);
  const { host, give, given, call, parts } = home;
  const rules = { plugins: { calendar: { catalog: "calendar", required: true } } };
  await give(rules);
  const { id } = (await given()).get("calendar")!;
  const engine = host.runtime.plugins;
  const remove = engine.remove.bind(engine);
  const removed = vi.spyOn(engine, "remove").mockImplementationOnce((...asked) => {
    const [input, caller, signal, admit] = asked;
    // The Host let it pass. Before the engine is ready for it, the company gives it again.
    putCompanyInForce(parts().database, { name: "Acme", ...rules });
    return remove(input, caller, signal, admit);
  });
  await give({});
  expect(removed).toHaveBeenCalledTimes(1);
  expect((await given()).get("calendar")).toMatchObject({ id, activeVersion: 1 });
  expect(await call(id, "today")).toBe("free");
  // What it gives no more still goes.
  await give({});
  expect(removed).toHaveBeenCalledTimes(2);
  expect((await given()).size).toBe(0);
}, 240_000);
