import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { wholeCompanyOf } from "@opensteer/database";
import { personalWebBuildId } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";
import { companyRelease } from "./company-release.js";
import { PluginPublisher } from "./plugin-publisher.js";
import { signedIn, startCompanyHome, type CompanyHome } from "./company-plugins.test-support.js";

const crmFiles = ({ manifest, service }: CompanyHome, value: number, more = "") => ({
  "plugins/crm/package.json": manifest,
  "plugins/crm/index.ts": signedIn(`${service}/crm`, value, more),
});

it("gives a Home the company's plugins, keeps them as the rules say and takes them back", async (test) => {
  const home = await startCompanyHome(test);
  const { service, give, given, states, call, command, installed, screen, accounts } = home;
  const crm = {
    name: "Acme CRM",
    required: true,
    accounts: { crm: { token: "crm-key" } },
    privateOrigins: [service],
  };
  const jira = {
    mcp: `${service}/mcp`,
    required: true,
    accounts: { server: { token: "jira-key" } },
    privateOrigins: [service],
  };
  const plugins = { crm, calendar: { catalog: "calendar", required: true }, jira };
  const secrets = { "crm-key": "first-secret", "jira-key": "jira-secret" };
  await give({ plugins }, crmFiles(home, 1), secrets);
  expect(states()).toEqual({ crm: "installed", calendar: "installed", jira: "installed" });
  const rows = await given();
  const id = rows.get("crm")!.id;
  expect(await call(id, "whoami")).toBe("200 Bearer first-secret");
  expect(await call(rows.get("calendar")!.id, "today")).toBe("free");
  expect(JSON.stringify(await call(rows.get("jira")!.id, "issues"))).toContain("ACME-1");
  expect((await installed()).map(({ name, company }) => [name, company])).toEqual([
    ["Acme CRM", { required: true }],
    ["calendar", { required: true }],
    ["jira", { required: true }],
  ]);

  // The company's account shows on its plugin alone, as the company's, and nobody can change it.
  // Nor can they change the plugin.
  expect(await accounts()).toEqual([]);
  const signIn = async () =>
    (await screen(id)).requirements.map(({ name, readiness, links }) => [name, readiness, links]);
  const account = {
    id: expect.any(String),
    provider: expect.any(String),
    label: "CRM",
    company: { required: true },
  };
  expect(await signIn()).toEqual([["crm", "usable", [{ account, current: true }]]]);
  expect(JSON.stringify([rows.get("crm"), await screen(id)])).not.toContain("first-secret");
  const refusedWith = async (input: Record<string, unknown>) => {
    const answer = await command(input);
    return answer.ok ? "done" : answer.error.message;
  };
  const { id: accountId } = (await screen(id)).requirements[0]!.links[0]!.account;
  for (const change of [
    { type: "plugins.account.unlink", pluginId: id, requirement: "crm", scope: "app", accountId },
    { type: "plugins.account.remove", accountId },
    { type: "plugins.account.update", accountId, label: "Mine" },
  ])
    expect(await refusedWith(change), change.type).toMatch(
      /^(Acme provides|Your company manages) this account\.$/u,
    );
  expect(await refusedWith({ type: "plugins.remove", pluginId: id })).toBe(
    "Acme requires this plugin, so it can't be removed.",
  );
  expect(
    await refusedWith({
      type: "access.set",
      change: { kind: "plugin", pluginId: id, source: { kind: "plugin" }, rule: "refuse" },
    }),
  ).toBe("Acme requires this plugin, so it can't be turned off.");
  expect(await refusedWith({ type: "plugins.rename", pluginId: id, name: "Mine" })).toContain(
    "Acme manages this plugin",
  );

  // One the company only offers is just as little the person's to change, and is theirs to remove.
  const offered = { ...plugins, calendar: { catalog: "calendar" } };
  await give({ plugins: offered }, crmFiles(home, 1), secrets);
  const calendar = rows.get("calendar")!.id;
  expect((await installed()).find((row) => row.id === calendar)).toMatchObject({
    company: { required: false },
  });
  expect(await refusedWith({ type: "plugins.rename", pluginId: calendar, name: "Mine" })).toContain(
    "Acme manages this plugin",
  );
  expect(await refusedWith({ type: "plugins.remove", pluginId: calendar })).toBe("done");
  await give({ plugins }, crmFiles(home, 1), secrets);
  expect(states()).toMatchObject({ calendar: "installed" });

  // Another secret goes into the same account; the plugin's version is what it was.
  await give({ plugins }, crmFiles(home, 1), { ...secrets, "crm-key": "second-secret" });
  expect(await call(id, "whoami")).toBe("200 Bearer second-secret");
  expect((await given()).get("crm")!.activeVersion).toBe(1);

  await give({ plugins }, crmFiles(home, 2), secrets);
  expect([await call(id, "version"), await call(id, "whoami")]).toEqual([
    2,
    "200 Bearer first-secret",
  ]);
  expect(
    await refusedWith({ type: "plugins.version.activate", pluginId: id, version: 1 }),
  ).toContain("Acme manages this plugin");

  // One that does not build changes nothing, and the next good one arrives like any other.
  await give({ plugins }, crmFiles(home, 3, "this is not code"), secrets);
  // Its IT hears what the compiler said of its own source.
  const said = expect.stringMatching(/ index\.ts:\d+:\d+: Expected/u);
  expect(states()).toMatchObject({ crm: ["installed", "plugin-invalid", said], jira: "installed" });
  expect(await call(id, "version")).toBe(2);
  await give({ plugins }, crmFiles(home, 4), secrets);
  expect(states()).toMatchObject({ crm: "installed" });
  expect(await call(id, "version")).toBe(4);

  // A Home that starts again with the same rules asks the engine nothing.
  const engine = home.host.runtime.plugins;
  await vi.waitFor(async () => expect(await engine.stopIfIdle()).toBe(true), { timeout: 30_000 });
  const { generation } = engine.state();
  await give({ plugins, supportUrl: "https://help.acme.com" }, crmFiles(home, 4), secrets);
  expect(states()).toMatchObject({ crm: "installed", jira: "installed" });
  expect(engine.state()).toMatchObject({ status: "idle", generation });

  // Suspended, in the middle of a call: it all stops and says why, and all of it stays.
  const waits = "Acme's settings on this computer can't be used right now, so this plugin waits.";
  const kept = await given();
  const cut = call(id, "slow").catch((error: unknown) => error);
  await vi.waitFor(() => expect(home.waiting).toHaveLength(1), { timeout: 30_000 });
  await give({ plugins }, crmFiles(home, 4), secrets, true);
  expect(await cut).not.toBe("200 done");
  for (const response of home.waiting.splice(0)) response.end("done");
  expect(await call(id, "version")).toMatchObject({ status: "refused", reason: waits });
  expect(states()).toEqual({ crm: "waiting", calendar: "waiting", jira: "waiting" });
  expect((await installed()).map(({ refused }) => refused)).toEqual([waits, waits, waits]);
  // A Home that starts like this knows none of the rules, and takes nothing back either.
  await give(null, {}, {}, true);
  expect(await call(id, "version")).toMatchObject({
    reason: waits.replace("Acme", "Your company"),
  });
  expect(await refusedWith({ type: "plugins.remove", pluginId: id })).toContain("can't be removed");
  expect(await signIn()).toEqual([["crm", "usable", [{ account, current: true }]]]);
  expect(await given()).toEqual(kept);
  await give({ plugins }, crmFiles(home, 4), secrets);
  expect(states()).toEqual({ crm: "installed", calendar: "installed", jira: "installed" });
  expect(await given()).toEqual(kept);
  expect([await call(id, "version"), await call(id, "whoami")]).toEqual([
    4,
    "200 Bearer first-secret",
  ]);
  expect((await installed()).filter((row) => "refused" in row)).toEqual([]);

  // Taken back in the middle of a call: the call ends, and nothing of the plugin is left.
  const slow = call(id, "slow").catch((error: unknown) => error);
  await vi.waitFor(() => expect(home.waiting).toHaveLength(1), { timeout: 30_000 });
  await give({ plugins: { calendar: plugins.calendar } });
  expect(await slow).not.toBe("200 done");
  for (const response of home.waiting) response.end("done");
  expect((await installed()).map(({ name }) => name)).toEqual(["calendar"]);
  const { rows: left } = await sql<{ accounts: number }>`
    select count(*)::int as accounts from plugin_engine.plugin_engine_accounts`.execute(
    home.host.store.database,
  );
  expect(left).toEqual([{ accounts: 0 }]);

  // A Home that may start no new work installs nothing, and still gives back what is taken.
  const { database } = home.host.store;
  await database
    .insertInto("mainComputer")
    .values({ singletonKey: "primary", leaseUntil: null } as never)
    .execute();
  await give({ plugins: { crm } }, crmFiles(home, 1), secrets);
  expect(states()).toEqual({ crm: "waiting" });
  expect(await installed()).toEqual([]);
}, 240_000);

it("leads a company's plugin to its private origins and never to the Home itself", async (test) => {
  const home = await startCompanyHome(test);
  const { service, give, given, call, states } = home;
  const { origin: self, port } = new URL(home.host.origin);
  const { port: beside } = new URL(service);
  const local = Object.values(networkInterfaces())
    .flatMap((held) => held ?? [])
    .find(({ family, internal }) => family === "IPv4" && !internal)?.address;
  // Whatever the rules name: the Home as it calls itself, by other names of this computer, and by
  // a name that only its address gives away.
  const names = [
    self,
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
  ];
  const files = crmFiles(home, 1);
  const crm = {
    required: true,
    accounts: { crm: { token: "crm-key" } },
    privateOrigins: [service, `http://localhost:${beside}`, ...new Set(names)],
  };
  // One that cannot be looked at is not ready, and says so.
  const gone = {
    mcp: "http://127.0.0.1:9/mcp",
    required: true,
    privateOrigins: ["http://127.0.0.1:9"],
  };
  const mine = {
    mcp: `http://localhost:${port}/mcp`,
    required: true,
    privateOrigins: [`http://localhost:${port}`],
  };
  await give({ plugins: { crm, gone, mine } }, files, { "crm-key": "secret" });
  expect(states()).toEqual({
    crm: "installed",
    gone: ["waiting", "plugin-unreachable"],
    mine: ["waiting", "plugin-unreachable"],
  });
  const { id } = (await given()).get("crm")!;
  const reach = (url: string) => call(id, "reach", { url });
  expect(await reach(`${service}/crm/whoami`)).toBe("200 nobody");
  expect(await reach(`http://localhost:${beside}/crm/zipped`)).toBe("200 unzipped");
  const refused = "NetworkRefused";
  for (const name of [...names, ...(local ? [`http://${local}:${port}`] : [])])
    expect(await reach(`${name}/v1/health`), name).toBe(refused);
  // Each hop is asked again: one of its own origins may lead to another, and not to the Home.
  const to = (url: string) => reach(`${service}/crm/to?url=${encodeURIComponent(url)}`);
  expect(await to(`http://localhost:${beside}/crm/whoami`)).toBe("200 nobody");
  expect(await to(`http://127.0.0.1:${port}/v1/health`)).toBe(refused);
  // What is given is asked at each request, not remembered from the start of one.
  await give(
    { plugins: { crm: { ...crm, privateOrigins: [`http://localhost:${beside}`] } } },
    files,
    {
      "crm-key": "secret",
    },
  );
  expect(await reach(`${service}/crm/whoami`)).toBe(refused);
  expect(await reach(`http://localhost:${beside}/crm/whoami`)).toBe("200 nobody");

  // All of that runs on this computer, which only a development build lets a company reach. In the
  // build people have the same rules lead nowhere here: not the plugin, nor the Host that asks a
  // server what it offers before it installs one.
  const strict = {
    plugins: { crm, probe: { mcp: `${service}/crm/heard/probe`, privateOrigins: [service] } },
  };
  await give(
    { plugins: { ...strict.plugins, probe: { ...strict.plugins.probe, required: true } } },
    files,
    { "crm-key": "secret" },
  );
  expect(await reach(`${service}/crm/heard/plugin`)).toBe("200 heard");
  expect(new Set(home.heard)).toEqual(new Set(["probe", "plugin"]));
  home.heard.length = 0;
  const boots = vi.spyOn(PluginPublisher.prototype, "collectGarbage");
  test.onTestFinished(() => boots.mockRestore());
  const web = await mkdtemp(join(tmpdir(), "company-plugins-web-"));
  test.onTestFinished(() => rm(web, { recursive: true, force: true }));
  await writeFile(join(web, "index.html"), "<!doctype html><title>Opensteer</title>");
  await writeFile(join(web, "app.js"), `globalThis.build=${JSON.stringify(personalWebBuildId)}`);
  const hostVersion = "0.0.0-company-plugins";
  await writeWebDistributionManifest({
    buildId: personalWebBuildId,
    directory: web,
    hostVersion,
  });
  const release = {
    mode: "production",
    webDistribution: {
      directory: web,
      expectedHostVersion: hostVersion,
      manifestPath: join(web, "opensteer-web.json"),
    },
  };
  await home.restart(() => void Object.assign(home.host.config, release));
  await give(strict, files, { "crm-key": "secret" });
  const named = expect.stringContaining(`names ${service}`);
  expect(states()).toEqual({
    crm: ["installed", "plugin-invalid", named],
    probe: ["error", "plugin-invalid", named],
  });
  for (const origin of [service, `http://localhost:${beside}`])
    expect(await reach(`${origin}/crm/heard/plugin`), origin).toBe(refused);
  // As for a name that only turns out to lead here, which the rules cannot show.
  const { database } = home.parts();
  const entry = wholeCompanyOf(database).current!.rules!.plugins.get("probe")!;
  await expect(
    (boots.mock.contexts.at(-1) as PluginPublisher).install(
      { owner: home.host.ownerId, signal: new AbortController().signal, company: true },
      {
        type: "plugins.install",
        source: { kind: "catalog", catalogId: "company:probe" },
        idempotencyKey: "probe",
      },
      companyRelease("probe", entry, () => undefined),
    ),
  ).rejects.toMatchObject({ reason: "plugin-unreachable" });
  expect(home.heard).toEqual([]);
}, 360_000);
